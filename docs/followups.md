# Follow-ups: open work (checked against the code 2026-09-27)

Everything below is known, unfinished work. Longer-term features live in
[planned-work.md](./planned-work.md); client and hydrologist questions are in
[plan.md § Questions for the client](./plan.md#questions-for-the-client).
Tick items off (or move them into an issue) as they are done.

This file holds the detail. Anything that blocks a release or waits on
someone outside the code also has a GitHub issue: release blockers #62,
the history scrub #63, the legal go-live gates #103, the information officer's POPIA
questions and the applicant decisions (D1–D3, WP-3.3) #90,
the hydrologist's decisions #46, the Step 2
persona run #51, planning outputs #53, the client's requests #54.

The buildable work is filed in batches by area, one issue per batch, so a
session can take a batch at a time; each batch issue names the section
here that holds each item's detail. Tick an item in both places.

| Batch | Issue |
| --- | --- |
| EWR and Reserve engine work | #64 |
| Calibration workflow (CR items) | #65 |
| Rainfall and data-quality tools | #66 |
| Engine model structure (causal model, dams, time-varying development) | #67 |
| Engine verification and regression coverage | #68 |
| Data-feed hardening | #69 |
| Printable and server-side reports | #70 |
| Licensing evidence pack (WP-3.14) and its dependents (the evidence report, [§ Evidence report](#evidence-report-issue-71)) | #71 |
| Water-use allocations, second slice | #72 |
| Applicants, scenarios and firm yield | #73 |
| Farmer view and alerts | #74 |
| CI, tooling and dependency hygiene | #75 |
| UI consistency and help text | #76 |

## The rename and the new domain (issue #551)

The app is Integrated Catchment - Water Balance Tool (IC-WBT) at
`icwbt.jaredhoward.com`; the code, the Terraform and the operator's runbook
([deployment.md § Moving the site to a new domain](./deployment.md#moving-the-site-to-a-new-domain))
are in. Still open:

- [ ] **Operator: the move itself.** The new child zone, its delegation from
      `jaredhoward.com`, the tfvars, plan, apply, the export and the two
      releases: the runbook's steps 1–17. Trigger: the issue #551 PR merged.
- [ ] **Operator: the estate's own records.** The cross-repo estate map
      (`templates` repo, `docs/estate-map.md`) and the `project-mgmt` repo
      name the site's hostname; add `icwbt.jaredhoward.com` (and the old
      one as a redirect) there after the apply. Not in this repo.
- [ ] **Retire `water-management.jaredhoward.com`.** Set
      `redirect_domains = {}`, apply, then delete the old zone's NS record in
      the parent and the old zone (the runbook's last paragraph). Trigger:
      three months with no page requests to the old hostname (CloudFront's
      request metrics, or the access logs if turned on), and no later than
      2027-04-30.
- [ ] **The app's own domain** (`icwbt.co.za` recommended, `icwbt.com`
      redirecting to it; issue #551's comment): the same runbook with an apex
      zone (`create_subdomain = false`), `icwbt.jaredhoward.com` joining
      `redirect_domains`. Trigger: the domain bought, in the client's name if
      they will own the brand.

## Sub-daily flow series stored summed (issue #829)

Before the fix, an hourly or 15-minute flow CSV was added up into days, so
its days were 24 × or 96 × too large. Any flow series stored then with a
day boundary was made that way. The operator checks production read-only
(the schema owner's `psql`; no write):

```sql
SELECT ts.project_id, ts.id, ts.kind, ts.name, ts.day_boundary
FROM time_series ts
WHERE ts.kind LIKE '%\_m3s' AND ts.day_boundary IS NOT NULL
ORDER BY ts.project_id, ts.kind, ts.name;
```

- [ ] Operator: run the query. No rows: tick this and the next. Rows: each
  series is uploaded again from its original file (now averaged), or its
  owner told; the runs that read it are re-run. A stored series can't be
  divided back safely (the readings a day aren't kept), so don't patch the
  values in SQL.
- [ ] Series revisions (`series_revision`, `day_boundary` kept) of a flow
  series hold the same summed values: restoring one brings them back.

## Blocking releases (operator)

The checklist for these is issue #62; the history scrub is #63.

- [ ] **Turn the AI assistant on in production (issues #610, #965).** Built
      off (`assistant_enabled = false`), so nothing here blocks a release
      until the chat is wanted. Then, in order (operator; [deployment.md §
      The assistant](./deployment.md#the-assistant)):
      1. Confirm the privacy notice that names Anthropic (`LEGAL_VERSION`
         2026-12-01, Privacy §5–§7) is live with the `web@` release that
         ships the panel, and that the client accepts the transfer below
         (operator agreement clause 6.1 and 11.4).
      2. Done 2026-12-01 (issue #965): the workspace `icwbt`, its $50
         monthly spend limit (the organization's limit is also $50) with an
         alert at $40, and its key on the service account `icwbt-prod`, in
         `infra-secrets/water-management/prod.sops.yaml` as
         `anthropic_api_key` (it may sit there while the assistant is off).
         Still to do: the vendor registry row (Anthropic, workspace `icwbt`).
      3. Release `backend@…` with this code first: the API it replaces
         refuses `ASSISTANT_PROVIDER=anthropic`, so the apply must follow.
      4. Set `assistant_enabled = true` and `assistant_budget_monthly_usd =
         50` (the spend limit) in `prod.tfvars.sops`, raise
         `budget_monthly_usd` by the fixed cost (deployment-tiers.md § The
         assistant), check the Lambda concurrency quota covers the two new
         reservations (infra/README.md § Operator steps), then plan and
         apply through `scripts/tf.sh`.
      5. Re-run the templates repo's `scripts/export-tf-vars.sh infra/` so
         the repository variables `ASSISTANT_FUNCTION_NAME` and
         `ASSISTANT_MODEL_FUNCTION_NAME` exist, then deploy `backend@…`
         again so the assistant and the proxy get their code.
      6. Run `infra/scripts/postapply-check.sh`, ask one question in a
         project, then check the workspace's usage page shows the call and
         that the `assistant-*` alarms are OK.
      Trigger: the release that turns the chat on.
- [ ] **The assistant's legal decisions (issue #610, counsel and the
      operator; docs/legal-status.md § Other open items).** Before
      `assistant_enabled = true`: (1) the transfer's s72 basis, now to
      Anthropic in the US (issue #965): Anthropic's DPA (EU clauses, no
      POPIA mechanism named) and s72(1)(c)–(d), or consent at first use
      (s72(1)(b)), which would need a first-use consent step in the panel; (2) operator agreement
      clause 11.4 promises a Client its projects can be kept off, but the
      switch is deployment-wide: confirm, narrow 11.4, or build a
      per-project switch first; (3) the Terms don't mention the assistant
      while the notice rests it on the agreement; (4) move `LEGAL_VERSION`
      (2026-12-01 now) to the release that turns it on, if later; (5) the
      operator: hold the `icwbt` workspace to US-only inference
      (`inference_geo` `us`, 1.1 × the price, priced in
      `assistant/pricing.ts`) or keep the default global routing. Trigger: before step 1 above.
- [ ] **Runs on the rejected reference-gauge formula (issue #500,
      engine 1.80.0–1.84.0).** Those engines levelled a unit's CHIRPS with a
      reference gauge set by × unit MAP ÷ the reference unit's MAP, which the
      operator's 2026-10-09 decisions replaced with k_unit (engine 1.85.0;
      engine-audit.md U1 says why it is not an erratum). Per-unit rain is off
      by default, but that doesn't prove no production run used it. Run the
      read-only check `unit-rain-reference-runs` on production (operator; the
      one-line `aws lambda invoke` in
      [deployment.md § Read-only production checks](./deployment.md#read-only-production-checks),
      which runs `SELECT project_id, id, engine_version, created_at FROM model_run WHERE engine_version IN ('1.80.0','1.81.0','1.82.0','1.83.0','1.84.0') AND inputs->'settings'->'unitRain'->>'mode' = 'perUnit' AND jsonb_typeof(inputs->'settings'->'unitRain'->'reference') = 'object'`
      in a read-only transaction through the migrate Lambda).
      If it answers `count: 0`, tick this. If it returns any, add an errata
      row to docs/engine-errata.md (keyed `run`, 1.80.0 to 1.84.0, fixed
      1.85.0, condition: `settings.unitRain.reference` set) and follow
      docs/legal/known-defect-procedure.md. Trigger: before the release that
      ships engine 1.85.0.
- [ ] **Cap or full-allocation runs published or outlooked before 213
      (issue #523 finding I).** Before migration 213 a project's baseline
      could cap use at, or scale demand to, the registered volumes; such a
      run's farm views carry each farm's figures worked out from its volume.
      The API now refuses to publish one or start an outlook on one, and
      withholds an older one's farm previews and outlook from viewers kept
      from the volumes, but a publication or outlook publication made before
      213 can still be what farmers see. Run the read-only check
      `pre-213-cap-runs` on production (operator; the one-line `aws lambda
      invoke` in
      [deployment.md § Read-only production checks](./deployment.md#read-only-production-checks)).
      `count: 0`: tick this. For each row with `current: true`: a
      `run_publication`, run the model on that project (it compares only
      since 213) and publish the new run, which supersedes it; an
      `outlook_publication`, withdraw it (and start and publish a new
      outlook on a compare-only run if farmers need one). Rows with
      `current: false` need nothing. Trigger: before the release that ships
      #527 (issue #523's operator list).
- [x] **GitHub variables for the background Lambdas (2026-09-25).** The
      backend release preflight (`deploy-backend.yml`, `REQUIRED_CONFIG`)
      refuses every `backend@` release until these repository variables
      exist: `WORKER_FUNCTION_NAME` (job queue, #10 part 1),
      `FETCHER_FUNCTION_NAME` (data feeds, #10 part 2),
      `RENDERER_FUNCTION_NAME` and `RENDERER_ECR_REPOSITORY` (server-side
      PDFs, #26). They are Terraform outputs (`infra/outputs.tf`), so after
      the AWS bootstrap below, re-run
      `~/github/templates/scripts/export-tf-vars.sh infra/` and check all four
      appear under the repo's Settings → Variables. — *Done:
      `export-tf-vars.sh` pushes them, last re-run 2026-10-25 (#571 step
      13); every `backend@` release since 2026-10-05 passed the preflight.*
- [x] **`production` environment branch/tag policy and the release-tag
      ruleset (#126, 2026-09-29).** The release preflight now refuses every
      release until the `production` environment deploys only from `main`
      and the `backend@*`/`web@*` tags, and an active tag ruleset stops those
      tags being created (except by an admin), moved or deleted. Run the
      one-line `gh api` commands in deployment.md § The production
      environment's branch and tag policy (steps 1–3), then its step 4 check.
      — *Done 2026-09-29: steps 1–3 applied, step 4 shows the three policies
      (`main`, `backend@*`, `web@*`) and the "Release tags" ruleset active.*
- [ ] **Propose the branch/tag policy for the templates repo (#126).** The
      templates repo's `backfill-prod-environment.sh` sets only the
      reviewer; propose deployment.md's steps 1–3 for its `base` branch so
      every estate repo gets them.
- [ ] **Renderer Lambda needs a two-step first deploy (#26, closed; now #62).** Lambda can't be
      created before its image is in ECR: apply without it, cut the first
      `backend@X.Y.Z` release (which builds and pushes
      `backend/renderer.Dockerfile`), then set `renderer_image_tag` to the
      tag it printed (`<version>-<sha12>`) and apply again. The image has never been built or run on
      Lambda; smoke-test one render in production and check its alarms
      (details under § Server-side reports).
- [x] **Raise the Lambda concurrent-executions quota before the first apply
      (2026-09-28, infra audit).** A new account's quota is 10 and AWS keeps
      10 unreserved, so every reserved concurrency fails to apply until it is
      raised, and `-1` (unreserved) is now refused by the variables'
      validation. In af-south-1 request at least the sum of the reservations
      + 10 (48 at the defaults; ask for 1000) and wait for the grant:
      infra/README.md § Operator steps, step 3. Then run
      `infra/scripts/preapply-check.sh` (step 7a: the quota, the us-east-1
      state bucket and sops key, the SES endpoint service, the RDS class,
      the CloudTrail trail the KMS key alarm needs) and
      plan only once it passes. — *Done: 1000 in af-south-1, granted
      2026-10-04 (#571 step 541a); `preapply-check.sh` passed before the
      first apply and again 2026-10-24.*
- [x] **After the first apply and first release, run
      `infra/scripts/postapply-check.sh` (#126, 2026-09-29)** and clear
      every FAIL: unconfirmed alert subscriptions, the RDS event
      subscription, the ECR policy, the site's 404s and bucket listing, the
      Function URL's 403 (infra/README.md § Operator steps, step 8). —
      *Done: run 2026-10-05 after the first apply and release, and re-run
      2026-10-25 after the move to icwbt.jaredhoward.com, all PASS (#571
      steps 16 and 16b).*
- [ ] **Prove RDS events reach the alerts topic** before client data, with
      the reboot and `postapply-check.sh --rds-event-test` (infra/README.md
      § Operator steps, step 10c): the topic policy's `aws:SourceArn`
      condition can't be proven by a plan.
- [x] **Confirm the database's KMS key before the first apply (#126,
      2026-09-29).** `rds_customer_managed_key` defaults to `true`: a
      customer-managed key (`infra/kms.tf`) that keeps cross-account snapshot
      sharing and AWS Backup cross-account copies possible, for $1–3 a month.
      Keep it, or set `false` for the AWS-managed `aws/rds` key, in
      `terraform.tfvars`. It can't be changed once the instance exists
      (deployment.md § Decide before the first apply). Disabling the key,
      scheduling its deletion, changing its policy or revoking a grant
      alarms (`kms.tf`), but only through CloudTrail: **make sure a trail
      logging write management events (KMS not excluded) covers the region
      before the first apply**, preferably the Organization trail from the
      management account; `preapply-check.sh`'s `cloudtrail` check FAILs
      until one does (infra/README.md § Operator steps, step 7a). — *Moot
      since the first apply (2026-10-05): the instance exists, so the key
      can no longer be changed, and `preapply-check.sh` (cloudtrail check
      included) passed before that apply.*
- [x] **SES production access.** Report links (#26), invites and password
      resets reach only verified addresses while SES is in the sandbox.
      Request production access in the chosen region before any client uses
      email. — *Done 2026-10-06: granted in af-south-1 (support case
      answered 2026-10-05).*
- [x] **AWS budget default is now $110** (`infra/variables.tf`
      `budget_monthly_usd`; was $60, $80, $90, then $100, #126), sized for af-south-1's ~$77
      idle (list prices re-checked 2026-10-04, deployment-tiers.md; ≈ $82 by the line items since 2026-12-26, custom metrics included, which `scripts/guards/tier_totals.mjs` now adds up), plus a derived $9/day budget (deployment.md § Budget alerts).
      Set ~85 in tfvars for us-east-1. — *Done: production's budgets exist,
      $110 a month and $9 a day.*
- [ ] **Owner decision: with the assistant on, idle is over the default
      budget's 80% alert** (2026-12-26, found by adding up the tier totals;
      repriced later the same day with the alarms and custom metrics from the
      Price List API). With `assistant_enabled`, the minimal tier's idle in
      af-south-1 is about $94 by the line items, $6 over the ACTUAL 80% line
      of the default `budget_monthly_usd = 110` ($88). The docs had said
      "≈ $87, a dollar under", then $90. Production has the assistant on: if
      its `budget_monthly_usd` is still 110, the 80% mail arrives every month
      at idle. Either raise it in production's tfvars or accept the monthly
      mail. The documents suggest 125 (245 for the full tier, 95 / 200 in
      us-east-1; `scripts/guards/tier_totals.mjs` holds the places that state
      it to each other), and on these totals anything from 120 clears the 80%
      line. **But no total holds production's fixed egress, about $13 a
      month:** with it the estimate is about $107, over 125's line ($100)
      too, and the budget that clears it is 135 ($108). No threshold or
      resource was changed, and production's own value (in
      `prod.tfvars.sops`) was not read.
- [ ] **The suggested us-east-1 minimal budgets sit under their idle**
      (2026-12-26). 85 (80% line $68) against about $69, and 95 ($76) against
      about $78 with the assistant. Not changed: budget values are the
      owner's. **Trigger:** the owner's budget decision above, or any
      us-east-1 deployment.
- [ ] **No idle total includes production's optional parts** (2026-12-26).
      The fixed egress (about $13 a month, on in production) is in no total;
      deployment-tiers.md § The assistant says so. **Durable fix:** a
      production column there, or the month's actual bill from Cost Explorer.
      **Trigger:** the owner's budget decision above.
- [ ] **Turn on Cost Anomaly Detection.** It is off by default so the
      first apply can't fail on an existing monitor: turn it on now the
      first apply is done (infra/README.md § Operator steps, step 11).
- [ ] **Data-feed terms** (operator, roadmap D7): DWS's terms for automated
      fetching and whether the fetcher's region can reach the site (it
      answered our network with HTTP 403, so the DWS parser is untested
      against the live page); CHIRPS-GEFS's licence before client use
      (details under § Features left half-way).

- [x] **Disclaimer and sign-off wording (WP-3.13, decision D10; issue #47).**
      Agreed 2026-09-28: the operator accepted revised wording, as operator,
      after three pre-counsel reviews (disclaimer, sign-off, farmer lines);
      no external legal adviser reviewed it. `DISCLAIMER` is version
      `2026-09-28`, status `agreed`; the sign-off statement is `signoff-2`
      (ten confirmations); farmer and alert-email lines name DWS beside the
      WUA, and each alert kind carries its own line. The record is
      [legal/disclaimer-review.md](./legal/disclaimer-review.md) (what
      changed, why, and § 6: what stays open for a lawyer, tracked in
      [legal-status.md](./legal-status.md) under Counsel review; the go-live
      gates and pre-fee items are issue #103; its known-defect procedure is
      built, 2026-10-01:
      [legal/known-defect-procedure.md](./legal/known-defect-procedure.md),
      awaiting counsel review with the rest).

- [x] **Client data in git history (#63).** Decided 2026-09-28: the public
      repo starts from one commit of the cleaned tree, and the full history
      stays in the private `project-water-management-old`, because rewriting
      reworded prose across every past commit can't be shown complete. Done:
      the tree was swept for client values, dates, counts, site
      descriptions, the second configuration and workbook names (three
      independent audits against the client data, the last with no high or
      medium findings), the value list joined the terms list in
      `infra-secrets/water-management/` (so `pnpm check:terms` guards it),
      and the issues that quote client data are re-filed clean at their own
      numbers, the originals archived there. Published 2026-09-28: the old
      repo is the private `-old`, the new one holds that single commit and
      issues #1–77 on their old numbers, and `pnpm check:terms` passes on
      its tree and history (checked from a fresh mirror clone).

- [x] **GitHub plan.** The repo is private on a free plan, so:
      - required reviewers and branch protection aren't available, which means
        the release preflight refuses every release;
      - CodeQL and Scorecard fail on every push;
      - since 2026-09-25, no Actions job starts at all ("recent account
        payments have failed or your spending limit needs to be increased"),
        so CI, the e2e shards and the Dependabot workflows are all dark. Fix
        the payment or spending limit under Billing & plans first, then
        confirm the next push to `main` goes green (nothing since then has
        had a CI run; #20, #60 and #61 were merged on local checks only).

      Make the repo public (after the history scrub above) or upgrade the plan. Then
      make `CI gate` a required check. — *Done: the repo is public, CI runs
      green on every push to `main`, and `main`'s branch protection requires
      `CI gate` (checked 2026-11-01).*
- [x] **Client names (WP-1.7).** The tree and the history are scrubbed
      (2026-09, `git filter-repo --replace-text`). The repo was then
      recreated from the clean history, because GitHub keeps old commits
      under PR refs: the previous repo is now the private
      `project-water-management-old` (it still holds the old history and
      issues; delete it once nothing is needed from it). The calibration and
      rainfall issues are re-filed without the names as #1 and #2 (originals
      archived in `infra-secrets/water-management/`).
- [x] **`production` environment:** run
      `templates/scripts/backfill-prod-environment.sh --apply`, with the
      operator as required reviewer. — *Done: `Absence0760` is the required
      reviewer (checked 2026-09-29).*
- [x] **AWS bootstrap:** follow `infra/README.md` steps 1–9a, then
      `export-tf-vars.sh`. Pick the region; the recommendation is af-south-1
      for everything, SES included ([deployment.md § Region
      recommendation](./deployment.md)). The default
      `budget_monthly_usd` (110) is already sized for it; set `dmarc_report_email`.
      — *Done: af-south-1; production has been live since 2026-10-05.*

## V1 run budget

The V1 acceptance criterion "a run finishes in under 2 s including storage"
(plan.md Phase 1) is measured by `runs/load.db.perf.test.ts` (`V1 demo
budget`, `pnpm test:backend:perf:db`, run alone): an invented catchment about
the client's size (a dozen or so nodes, several crops on a couple of dozen
planted areas, one transfer, four daily records of 16 000 days, about four
and a half decades) through `POST /projects/:id/runs`, median of 5.
It measured **11.1 s** on the dev laptop on 2026-11-01, and **1.5 s** (1.85,
1.51, 1.52, 1.42, 1.65 s) after the fixes below. Each run stores 400-odd series,
~22 MB in `run_series`.

- [x] Cut the storage cost (2026-11-01, 304_run_series_store_cost.sql). The
      profile split the 11.1 s differently from the first guess ("~7.5 s
      storing"): **6.8 s** was one input query, `chirpsSeriesChoice`, which
      found a series' first and last filled day by subscripting the array once
      a day, detoasting the whole record each time (now one `unnest … WITH
      ORDINALITY` pass, 3 ms; the feeds' `runSeries` and `targetSeries` had
      the same pattern and the same fix). Storing was **3.7 s**: 1.2 s of
      Node formatting ~95 MB of array text, the server parsing it and
      compressing with pglz (3.4 s for the insert in all), and 0.33 s
      stamping, 0.3 s of it `array_send` re-reading every value to hash it.
      Now the arrays go in binary (`db/float8Array.ts`), constant series
      (113 of 432) are built in the server with `array_fill`, the column
      compresses with lz4, and the stamp is signed from the hashes of the
      bytes sent (`app_run_signing_digest`, 12 ms): insert ~0.5 s, the run
      ~1.5 s, the column, values, readers and every digest unchanged
      (data-model.md § Time-series storage). Rejected: `COPY … BINARY`
      (Postgres refuses `COPY FROM` into a table with RLS for a role it
      applies to); a packed-bytea or S3 blob (WP-4.9) would change every
      reader of `run_series`, many in SQL functions, for ~0.3 s more.
- [ ] **The engine is now most of a run: ~0.85 s of the 1.5 s** (the run
      itself and its self-checks, `verify/checks.ts` ~0.3 s), and the
      measured Node CPU (~2 s, GC threads included) scales to ~3 s on the
      API Lambda's 0.58 vCPU. The local criterion holds with ~25 % headroom;
      a busier laptop or a bigger catchment eats it. Durable fix: profile the
      engine's self-checks (run them once per run, not per pass, or sample
      them) before adding more per-day work. Trigger: the V1 test's median
      passing 1.8 s, or a Lambda run of a client-sized catchment over 3 s.
      **Measured 2026-11-25 (issue #838):** the checks already run **once
      per run**, not per pass: `runModelChecked` → `withVerification` →
      `verifyRun` is their only caller, and it runs once on the finished
      output. On an invented catchment the size of the V1 test's (a dozen
      units on two arms, a few crops on a couple of dozen planted areas, one
      transfer, a multi-decade daily record; medians of 7, Node 24, laptop busy with other sessions' tests):
      `runModel` 270 ms, `verifyRun` 253 ms, `runModelChecked` 649 ms. Per
      check: `checkWorkings` **143 ms** (over half), `checkTransferLimits`
      26, `checkBalance` 24, `checkEwrAttribution` 18, `checkOperatingRules`
      8, the other eight under 4 ms each. So there is no per-pass repeat to
      remove. What's left: `checkWorkings`'s per-day recompute of the
      intermediate columns, and the ~125 ms `runModelChecked` spends beyond
      `runModel` + `verifyRun` (the water balance and `runDrought`), both not
      yet profiled. Next step: a CPU profile of `checkWorkings` on that
      catchment, then share its work, keeping every check.
      **Profiled 2026-11-25 (issue #841):** the recompute itself was not the
      cost. Most of `checkWorkings`'s time was overhead around it: the
      borehole replay built a new `pump` closure every day (esbuild's
      `--keep-names`, which the Lambda bundles use too, names each one with
      `Object.defineProperty`, ~25 % of the profile) and asked for the month
      twice a day even on a farm with no boreholes; each day also built its
      `where` text (number to string) and three empty arrays, and called
      `monthOfEpochDay` up to five times; `dailyDemandFactor` filled its
      array through `Float64Array.from` with a mapping function. Now the
      closure is made once per farm, the month check is skipped with no
      boreholes, the months are worked out once per run (`calendarMonths`),
      the text is built only on a failure, the arrays are reused, and the
      factor is a plain loop. Every comparison and tolerance is unchanged,
      so no check compares anything new. Same script, interleaved before and
      after on one checkout, medians of 7, Node 24, load average 2.6–3.7
      (other sessions' jobs): `checkWorkings` **149–153 → 71–75 ms** (one
      after-run read 98 ms while the load spiked), `verifyRun` 259–282 →
      178–195 ms, `runModelChecked` 673–701 → 582–623 ms. The checked run's
      fingerprint is identical before and after (a6342d9e0ab33646 on this
      main; #838's dd0d2bebfeeb59a7 was an older main). What's left in
      `checkWorkings` is the day's arithmetic and its `near` comparisons
      (~60 % of its profile), which are the checks themselves.
- [ ] **Verifying a run still re-hashes its rows** (`app_run_digest`, 0.3 s
      for a client-sized run) on every `GET …/runs/:runId`, sign-off and
      decision. Fine for one run; a list that verified many would not be.
      Durable fix if it's ever needed: a per-series hash kept by a trigger
      (`BEFORE INSERT OR UPDATE`, which `water_app` can't bypass), so the
      digest reads 432 hashes instead of 7 million values. Trigger: a route
      that verifies more than a handful of runs at once.

## The rain data copy (issue #604)

Round 2 built CHIRPS on our own copy behind `CHIRPS_SOURCE`
([architecture.md § Our copy of the rain data](./architecture.md#our-copy-of-the-rain-data)).
Production still reads CHC. What Round 3 has to do, besides its own pieces
(GEFS and DWS on the copy, retiring per-feed fetching, reference-data
provenance, `ingest/verify_copy.py`):

- [ ] **Run the cutover** ([deployment.md § The data
      mirror](./deployment.md#the-data-mirror), *The cutover*): the job's
      daily runs with `MirrorLagDays` reporting, the backfill (`rnl` from
      1981-01, `sat` from 2000-06, its first byMonth file), verification
      (`ingest/dev.sh verify`), then `chirps_source = "mirror"`
      and the paused CHIRPS feeds back on (#571), and once the DWS records are loaded
      `dws_source = "store"`, whose apply removes the per-feed queues
      ([deployment.md § The cutover](./deployment.md#the-cutover)). Each
      `terraform apply` with the operator's go-ahead.
- [x] **The daily rnl and sat runs give up the day when the fetcher holds
      CHC's slot.** Done: a daily run that finds the slot held reserves the
      next turn (`reserved.json`, renewed every 15 s, never over another
      waiter's live reservation) and waits inside its own 900 s run until
      160 s before its deadline (`ingest/lease.py` `hold_host_waiting`,
      `lambda_handler.py` `DAILY_RUN_WORK_S`: a last look 740 s in), which
      outlasts one per-feed fetch (524–707 s seen) by 33 s; the next fetch yields the freed slot to it. It
      doesn't wait out a backfill execution's hold. No Terraform change (an
      async retry or a second schedule would need one, and a 5-minute
      reservation would lapse before a second rule fired); it ships with the
      ingest image ([deployment.md § Backfill](./deployment.md#backfill)).
      Left as accepted: a fetch that took the slot just before the run
      started can still outlast the wait, and that day's run then ends
      `busy`, the next day's catching up (finals arrive once a month, so the
      cost is at most a day's delay of one file).
- [x] **The portfolio counts a copy-behind feed as stale.** Done: the
      portfolio and project-list routes pass `rainCopy(db)` into
      `loadPortfolio`/`loadMyOutcomes`, which count such feeds in a new
      `feeds.copyBehind` (neither ok nor failing), named apart on the Data
      column ("1 of 2 feeds waiting for our rain copy"). `portfolio.ts`
      judges feed health without the copy (`feedHealth(f, today, tz)`), so
      a feed the panel shows as **Copy behind** counts there as failing or
      stale once its data is old. Pass the copy (`rainCopy(db)`) into
      `loadPortfolio`/`loadMyOutcomes` and decide what the tile counts it as
      (neither ok nor failing, with its own count, is the honest one). Same
      trigger: before the cutover, since nothing is ever copy-behind until
      then.
- [ ] **The sample copy's dates.** The committed copy
      (`backend/fixtures/mirror/`) is fixed at 2026-02-09, and the panel
      counts its lags to that day (`rainCopy.ts` `SAMPLE_COPY_MADE`), so dev
      and e2e show it on time with its own dates. If the worker comes to
      shift the sample copy's days to today in fixtures mode (as the file
      fixtures re-date themselves), `rainCopy.ts` should report the shifted
      days too, so the line matches what feeds read.
- [x] **Loading DWS's reply in production** (R3-B). Built (#618 step 6b):
      `load-reference.yml` kind `dws` loads one station's saved
      `HyData.aspx` page or DWS reply from the reference bucket through
      the migrate Lambda, as `dws-request` rows (origin `dws`) by the same
      reader and writes as `pnpm import:dws`, recorded in `reference_load`
      (258); the `dws-coverage` read-only check says which stations are
      covered ([deployment.md § DWS gauge records](./deployment.md#dws-gauge-records)).
- [x] **Table datasets' originals and upstream versions** (R3-D). Done
      2026-12-25: `load-reference.yml` takes optional `originals` (a folder
      under `originals/<kind>/`) and `upstream_version` inputs, checked in
      the check job and again by the migrate Lambda, and a table load
      records them in migration 248's columns on its `reference_load` row
      ([deployment.md § Refreshing a dataset](./deployment.md#refreshing-a-dataset)).
      The file list followed on 2026-12-26 (the operator's choice of option
      (b), PR #1047's proposal): `bin/upload-originals.sh` uploads a table
      dataset's originals and writes `reference/<kind>/<version>.originals.json`
      (`wm-table-originals/1`), and a load given `originals_manifest` with
      `originals_manifest_sha256` records each file's key, SHA-256 and size
      in `reference_load.originals`. No IAM change: the migrate role still
      reads `reference/*` only, so the record is what the operator hashed at
      upload, not what is in the bucket now
      ([security.md § The map's data in production](./security.md#the-maps-data-in-production)).
      What is left is under § Infrastructure edge (the datasets loaded
      before it, the migrate Lambda's log line, the first run of its DB
      test).
- [ ] **Retire per-feed fetching, stage 2** (R3-C built stage 1: with
      both flags on the new values Terraform removes the queues, and the
      worker and API refuse live requests; [deployment.md § The
      cutover](./deployment.md#the-cutover)). **Trigger:** both
      `chirps_source = "mirror"` and `dws_source = "store"` in production
      for 30 days with no rollback. Then delete, in one PR with its tests
      and docs:
      - [ ] the per-feed `FetchRequest` mode of `backend/src/lambda-fetcher.ts`
            (the SQS batch handler, `parseFetchRequest`, the
            `feed_fetch_failed` log line and its reason codes), keeping its
            daily-ingest, GEFS and DWS-weekly modes;
      - [ ] `FEED_FETCHER` (`jobs/transport.ts` `feedFetcher`, its
            `config/production.ts` entry, the SQS and inline branches of
            `jobs/handlers/feed-fetch.ts`), `FETCH_REQUESTS_QUEUE_URL`,
            `INGEST_RESULTS_QUEUE_URL`, the `feed_ingest` job and
            `feeds/schedule.ts` `acceptIngestResult`, the worker's
            `ingest-results` routing in `lambda-worker.ts`, and the
            `FetchRequestMessage` / `IngestResultMessage` types;
      - [ ] the CHC HEAD re-check of cached finals for origin `chc`
            (210_chirps_final_recheck, `cellCache.ts` `RECHECK_*`,
            `claimRecheck`'s HEAD half, `recheckChirpsFinals`): the copy's
            manifests and revisions replace it (245/246); keep the stale
            re-reads the revisions mark;
      - [ ] the refused / throttled backoff branches that only a fetcher's
            answer reaches (242_feed_refused_backoff, 243_feed_next_attempt)
            in `feeds/schedule.ts` and the ingest, by a forward migration
            that keeps the columns the scheduler still reads, or drops them
            expand/contract;
      - [ ] the per-feed sources' live readers that only the fetcher's
            per-feed mode calls (`fetchChirpsCells`, `fetchChirps`,
            `fetchGefs`, the DWS page fetch) where the scheduled passes
            don't share them, and their fixtures-mode paths in dev (dev
            already reads the copy and store by default);
      - [ ] Terraform's `local.per_feed_fetching` switch and the `moved`
            blocks (`infra/feeds.tf`), once no state still holds the
            queues, and the tftests that cover per-feed fetching
            (`cutover.tftest.hcl` and the queues' assertions elsewhere).
- [x] **Two thresholds in two places.** The app's
      `COPY_FINAL_LAG_DAYS` (75, `feeds/health.ts`) matched
      `ingest_lag_alarm_days`'s default by hand; a prod tfvars that changes
      the alarm didn't move the app. Done 2026-10-31: Terraform passes
      `ingest_lag_alarm_days` to the API Lambda as the `COPY_FINAL_LAG_DAYS`
      setting (`infra/lambda.tf`; only the API reads it), `copyFinalLagDays`
      reads it with 75 as the local default, the API's production check
      refuses a value outside 60–3650 whole days (the variable's validation
      matches), and `tests/ingest.tftest.hcl` asserts the two agree.
- [x] **ECMWF quantile mapping is fitted on cells, applied to area means**
      (R4-C, [data-sources.md § ecmwf-ens](./data-sources.md#ecmwf-ens)).
      Done (issue #835): `ingest/ecmwf_qm_fit.py --basis area|both` fits on
      area means (per `--block` of cells, or each `--regions` box whole),
      the feed applies an area group before a per-cell one (`qmGroupFor`),
      and `--holdout-from` compares the two fits on held-out days (tested
      on a synthetic copy). Left for the operator: run `--holdout-from` on
      the real archive once it holds a season, and write the first fit with
      the basis that wins.
- [x] **The uncertainty bands don't vary ERA5-Land or IMERG Late**
      (R4-B, [model.md § 2.10e](./model.md#210e-uncertainty-bands-engine--0260-issue-4-phase-9)).
      The ensemble's rain-source members run CHIRPS alone with
      `gapRain: null` (`packages/engine/src/uncertainty/ensemble.ts`), so a
      project that fills its gaps from ERA5-Land or IMERG Late gets bands
      that leave out the uncertainty in those products and their
      corrections. **Durable fix:** a rain-source member per product the
      run reads (that product alone, every day corrected by its own fit, as
      the CHIRPS-only member is), split evenly with the others, and the
      members' rain source named in `run_uncertainty`. **Trigger:** the
      first client project that sets `settings.gapRain` to a product, or an
      evidence pack on one. — *Done (issue #834): a rain-source member per
      gap-filling product the run reads (`era5l`, `imerg_late`), split
      evenly with the others, each member's `rain` naming its source in
      the result and in `run_uncertainty` (no migration: the options and
      members are stored as JSON); a project without `settings.gapRain`
      gets the same bands to the bit.*
- [ ] **Confirm AgERA5's and NASA POWER's live shape** (R5-E). Built on
      synthetic fixtures only (operator decision, 2026-10-27): the AgERA5
      request (`variable: reference_evapotranspiration`, `version: 2_0`,
      the area subset), its file's variable name, units and grid lattice,
      and its lag (assumed about a week), and POWER's regional JSON shape
      and its largest tile, are checked by the readers, which refuse
      anything else. **Trigger:** the CDS account (#618 7b–7d), then one
      `agera5_et0` backfill month and one `power_et0` run with the
      operator; fix what the reader refuses, then switch the schedules on.
- [x] **The catchment boundary's proposal for a reference ET feed
      (2026-11-01).** Done: Data feeds → Attach a feed → Source *AgERA5 …*
      → Area *The catchment boundary, from the map* proposes the boundary's
      cells on our copy's own 0.1° grid (`…/feeds/agera5_et0/from-boundary`,
      one code path with CHIRPS's in `feeds/fromBoundary.ts`, cells cut by
      `boundaryCells.ts ET0_GRID`), into `evap_et0_mm`, with no daily product
      ([maps.md § Rain from the boundary](./maps.md#rain-from-the-boundary),
      *Reference ET from the boundary*). Each unit's parcel stays CHIRPS
      only: a unit's own series is rain (209_unit_rain_series).
- [x] **Credit AgERA5 and NASA POWER in a run's report and exports
      (2026-10-30).** Done: a run records `et0Products` from the feed's
      days GR4J read, and the report, CSVs, workbook, evidence pack README
      and Data sources page credit them ([data-sources.md § ERA5-Land](./data-sources.md#era5-land-r4-a), *Where the credits show*).
- [x] **Record which product wrote each reference ET day (2026-10-30).**
      Done: the ingest records the days each product wrote
      (`time_series.feed_agera5_days` / `feed_power_days`,
      292_feed_et0_product_days, kept within `feed_days` by the same
      merges and cleared with it), and `runs/execute.ts` `et0FeedDays`
      reads them instead of splitting at `last_meta.agera5Through`, so a
      POWER day the feed never re-read after AgERA5's month landed is
      credited to POWER. A day written before 292 has no product recorded
      and credits both ([data-model.md § Feed days](./data-model.md#feed-days-031_feed_dayssql)).

## Observing dams (issue #604 Round 5)

Round 5 built the dam observations, off in production
([architecture.md § Dam observations](./architecture.md#dam-observations),
[deployment.md § Dam observations](./deployment.md#dam-observations)). What's
open:

- [ ] **The operator's production steps.** Broken: nothing observes a dam in
      production until the operator runs
      [deployment.md § Dam observations](./deployment.md#dam-observations),
      *Turning it on*: the Waterbodies polygons loaded for the region
      (`load-reference.yml` kind `waterbodies`), a backend release with
      migration 261 and the `dams-weekly` mode, at least one traced dam,
      then `dam_observations_enabled = true` (plan, then the operator's
      go-ahead for the apply). Durable fix: those steps, then watch the
      first day's `dams_pass` and `dams_tick` log lines and both heartbeat
      alarms. Trigger: a client project with traced dams that wants the
      modelled-vs-observed dam area.
- [x] **The frozen Waterbodies series (2026-10-30).** DE Africa's v0.0.2
      per-waterbody CSVs on S3 ended 2023-09-17. DE Africa (Michael
      Wellington, to the operator) named the v0.0.3 Waterbodies API the
      supported way to the series, current within about a week; the pass
      now reads it (an id per uid from their WFS, then the series,
      incremental weekly), and `dam-recency-waterbodies` alarms on it
      (data-sources.md § deafrica-waterbodies-series).
- [x] **v0.0.3 polygons against v0.0.2 series: the uids (2026-10-30).**
      Settled by the same change: polygons and series are both v0.0.3, the
      WFS maps each v0.0.3 uid to its API id, and a uid it doesn't know is
      recorded `no_waterbody` in the pass's status rather than read against
      another version's series.

## Regional GR4J prior (issue #622)

Round 3 of 2026-10-28 built steps 1–3 and the pure part of step 4
([model.md §2.10m](./model.md)): the data-source rows, the soil water
capacity grid (migration 268), the `gr4j-donors` reference kind (migration
269) with its offline fit, and `regionalPrior` with its leave-one-out score
and soil x1 relation. Round 4 (`feat/r4-priorcal`) wired it in and built
step 5. What's done and what's open:

- [x] **Step 4's wiring: the prior in `calibrate()`.** Done: the optional
      `prior` (a two-piece log-normal penalty over the free parameters,
      weighted in skill units) and `bounds: 'prior'` (the p10–p90 box), off
      by default and bit-identical when off (`prior-calibrate.test.ts` pins
      whole reports' hashes); each calibration zone takes the prior built
      for its own units (`calibrateStepwise`'s `prior(step)`, refused for
      another target); the fit record carries the prior, the donor set's
      SHA-256 and its reference load. Reviewed by engine-reviewer.
- [x] **Step 5: show and apply the prior.** Done: `GET
      /projects/:id/gr4j-prior` and `POST …/gr4j-prior/start`, the
      Calibration page's Regional prior panel (ranges, donors, LOO skill,
      "No skill", Start from the prior), Fit automatically's penalty and
      box choice, the fit record's line, the evidence pack's § 3 line
      (`evidence-22`), the four sources' credits on `/data-sources`, and
      `regional-prior.spec.ts`.
- [x] **A flow-space leave-one-out score.** Missing: the LOO score is in
      parameter space (log error of the p50 against the plain median), and
      the panel now shows it as the prior's skill. Flow space is what the
      hydrologist judges: KGE′ of the prior's p50 run on each held-out
      donor, against its own fit. Durable fix: `fit-donors.ts` runs it
      after the fits, with the forcing it already holds, and stores it on
      `gr4j_donor_dataset` (a new column, a forward migration); the panel
      shows both. Trigger: the first real donor fit, before the prior is
      used for a real catchment.
      Done (2026-11-25, 362): `fit-donors.ts` `flowLeaveOneOut` runs each
      held-out donor's prior p50s (regionalPrior over the others, the ranges
      a start uses) on its own forcing and scores KGE′ beside its own fit on
      the same days; the medians and n go in the file (`looFlow`) and on
      `gr4j_donor_dataset` (`loo_flow_kge`, `loo_flow_kge_fit`,
      `loo_flow_n`); the panel shows "Skill (parameters)" and "Skill (flow)"
      (model.md §2.10m). Open for the hydrologist: what flow-space KGE′, or
      drop from the donors' own, counts as "no skill" (no badge yet).
- [x] **Donors at a typical bound.** Broken (maybe): donors are fitted on
      Perrin's typical bounds, so x4 of a large basin or x1 of a semi-arid
      one can stack at a bound, and the prior's p10–p90 can never leave the
      box. `fit-donors.ts` prints the count per parameter; nothing records
      it per donor. Durable fix: a per-donor at-bound column (a forward
      migration), then with the hydrologist either fit donors on the wide
      bounds or leave a bound-hit donor out of that parameter's quantiles.
      Trigger: the first real fit's counts.
      Done (2026-11-25, 362): the recording. Each donor's file entry and
      `gr4j_donor.at_bound` hold the free parameters its fit left within
      1 % of a typical bound, with the side (`x4:high`); the fit prints the
      count per parameter and side, and the panel says how many kept donors
      are at one. Open question for the hydrologist, once a real fit's
      counts are in: refit the donors on the wide bounds, or leave a
      bound-hit donor out of that parameter's quantiles (or neither, if the
      counts are small). Nothing decides it yet; the prior still uses every
      donor as fitted.
- [ ] **The prior's forcing against the target's.** Donors are fitted on
      uncorrected CHIRPS v3 finals; a target's MAP and aridity come from its
      own forcing (station or CHIRPS rain, GR4J's PE), and the donors' from
      HydroATLAS. A target running on station rain, an areal correction or a
      CHIRPS correction should be told its prior comes from other forcing
      (parameters absorb forcing bias). Durable fix: a note in the fit
      record and the panel naming the target's rain source against the
      donors', and a `targetAttributeSource` on the provenance. Trigger:
      the first real donor fit.
- [ ] **A target's own attributes.** Missing: the target has area, MAP and
      aridity from the project, but no slope, clay, sand or forest, so the
      donors are compared on three attributes and distance. Durable fix:
      load BasinATLAS level-12 sub-basins (CC BY 4.0, figshare; read its
      record's licence field first, data-sources.md § GR4J priors) as a
      reference kind, and area-weight them over the boundary (and a zone's
      units, once units have polygons), as the soil grid is. Trigger: the
      operator's real donor load.
- [x] **The donors on the Map.** Done (2026-11-25): the Map tab's
      **Prior donors** layer (`layers=donors`, off by default, linked on
      from the Regional prior panel's donors fold) draws the kept donor
      outlets for the panel's target (`priorZone=`) from the GET's `donors`, sized and
      labelled by weight and joined to the target, lists them in the
      Layers box, says why when there is no prior, and credits a real
      GRDC-Caravan set while drawn (maps.md § Prior donors).
- [ ] **The ensemble in the prior's box (CR-1).** Missing: after a fit in
      the prior's box the uncertainty ensemble samples Perrin's typical box
      instead, with a note (`resolveEnsembleOptions`). Durable fix: sample
      the fit record's prior box, as `bounds: 'prior'` with the ranges in
      the ensemble's options and result (the evidence rule's bounds widened
      to name it). Trigger: the first fit with the prior that feeds an
      evidence pack's ensemble.
- [ ] **The prior in automated calibration's rules.** Missing: the server's
      rules (§2.10j) fit with wide or typical bounds only. Durable fix: a
      rules option for the prior (use and weight), the server building the
      prior per case's target from the loaded donors, recorded in each case.
      Trigger: a project calibrating by rules on a short record.
- [x] **What the prior cost the fit.** Missing: the report gives the
      penalty at the start and the fit, but not the objective with the prior
      left out, so a hydrologist can't see how much KGE′ the prior cost.
      Durable fix: an optional unpriored full fit, as `marPenalty.unpenalised`.
      Trigger: the hydrologist asking, or a fit whose penalty at the fit is
      large. Done (2026-11-25): `CalibrateOptions.fitWithoutPrior` (engine
      1.120.0, off by default) fits the whole record again without the prior
      and reports it as `prior.unpriored` with a note; Fit automatically's
      "Also fit without the prior" box asks for it, and the result and the
      fit record say "Without the prior: KGE′ … (… with it); the prior cost …"
      (model.md §2.10m, ui.md § Calibration).
- [ ] **Step 6 (optional): x1 per unit by PAWC.** Changes `runModel`, so it
      needs its own `ENGINE_VERSION`, the `verify/` mirror, an invariant
      (equal PAWC across units reproduces the shared parameters bit for
      bit) and an engine-audit.md entry. Trigger: only after step 5 is in
      use and the hydrologist asks for it (#622 open question 4).
- [ ] **The operator's loads.** Nothing uses the prior in production until
      the operator builds the soil grid, fits the donors and loads both
      ([deployment.md § Reference datasets](./deployment.md#reference-datasets),
      *Soils and GR4J donors*). Fitting needs the copy's CHIRPS v3 finals
      back to 1981 and a real dPET grid in the checkout's database. Trigger:
      step 5 shipping. The hydrologist accepts the donor criteria (≥ 8
      years, < 5 % regulation, ≤ 10 000 km², and the proposed KGE′ ≥ 0.5
      on the donor's own record), the similarity method and the penalty's
      provisional default weight (0.1) first (#622 Blockers).

## A modelled Class-A pan grid (issue #646 item 7)

Round 3 of 2026-10-28 built PenPan (`ingest/penpan.py`), the operator's grid
and validation (`ingest/apan_grid.py`) and the local load. Production refuses
it ([data-sources.md § penpan-apan](./data-sources.md#penpan-apan)). What's
open:

- [ ] **The validation and the hydrologist's sign-off.** Missing: `apan_grid.py
      validate`'s report against DWS Class-A pan stations' monthly means, and
      the client hydrologist's judgement on it: is the ratio by month close
      enough to 1 (McMahon et al. found 1.078 over 68 Australian stations)?
      Screened or unscreened (`--screen`)? Which ground albedo? Durable fix:
      the report, the sign-off recorded on the data-sources row, then one
      change that makes the row `reference load` and lets `referenceLoad.ts`
      and `map-data-gates.mjs` take a PenPan grid, with its tests. Trigger:
      DWS's permission covering evaporation station records (#646 item 6).
- [ ] **PenPan-V2.** Missing: Lim, Roderick and Farquhar (2016, J. Hydrol. 540,
      641–658) add the pan's wall heat exchange for monthly steady-state use,
      and it fit Australian pans better than PenPan. Its equations could not
      be confirmed from a readable copy of the paper, so they aren't guessed.
      Durable fix: `penpan_v2` beside `penpan_day`, tested on the paper's
      worked values, and the method text naming the version. Trigger: a copy
      of the paper, or the validation showing PenPan's bias is too large.

## A-pan for each unit from the CCWR grid (done, 2026-11-09)

The operator first asked that, with the CCWR A-pan grid chosen, each
hydrological unit run on its own monthly A-pan, then put it on hold, then
asked for it again on 2026-11-09 as a choice in Model settings → Demand →
**A-pan from**: **CCWR A-pan (Catchment)** (the one averaged row, as
before) or **CCWR A-pan (Hydrological Unit)**.

- [x] **Each unit's A-pan from the grid, shown.** The Hydrological Unit
      option's table: each unit's 12 monthly means over its outline beside
      the catchment average, its year and difference
      (`GET …/map/unit-apan`, docs/maps.md § A-pan for each unit).
- [x] **Per-unit A-pan in the engine (1.117.0).** Crop demand, a dam's
      evaporation and GR4J's PE per unit, with the operator's three answers
      (docs/model.md §2.3b; engine-audit.md AP1, AU1–AU3), saved per unit
      with Use (`POST …/map/unit-apan`), the cross-check and both generators
      drawing it, methodology version 15.

## Future climate, observed ET and Sentinel dam views (issues #621, #623, #624)

Rounds 1 to 4 of 2026-10-29 (PR #655) built #621's register row, the `climate.delta`
op, the CMIP6 ingest, § 8 Future yield and the Scenarios tab's future climate
picker (282); #623's register rows, `et_observation` (277) and the WaPOR pass;
#624's register rows, the `s2`/`s1` sources (278), the Sentinel-2 and
Sentinel-1 passes and Sentinel-2 wet days in evidence packs (`evidence-24`);
and the shared COG reader (`backend/src/raster/`). The rest of each issue's
plan stays on the issue. Found while building:

- [x] **Sensitivity may double-count rain under per-unit station rain
      (unconfirmed).** `packages/engine/src/uncertainty/sensitivity.ts`
      scales a station's record and the unit's MAP but not the station's own
      MAP, so a unit levelled to its station by MAP ratio (§2.4i) may see the
      rain factor twice. Durable fix: a probe on a one-unit network with an
      assigned station that compares a rain factor of 1.1 through sensitivity
      with `climate.delta` (which scales every MAP by one factor, §2.17); fix
      sensitivity to scale MAPs the same way if they differ, with an
      `ENGINE_VERSION` bump. Trigger: the next engine round.
      **Refuted (round 3, O):** sensitivity never scaled a station's record; the real defect was an under-count for catchment stations, fixed as ER-31 in engine 1.108.0 (the rain factor now moves every rain record and MAP, as `climate.delta` does).
- [x] **Check the COG reader against real headers.** `raster/cog.ts`'s
      BigTIFF, LZW, 16-bit predictor 2 and float predictor 3 paths are tested
      only against our own `cogWrite.ts`. Durable fix: read one real WaPOR
      `L2-AETI-D` header and one Sentinel-1 RTC VV and MASK header (a few range
      requests, no data kept; S1's format so far comes from STAC metadata and
      the spec page only), and commit a synthetic fixture with the same tag layout.
      Trigger: #623 step 4 or #624 step 4, before either source is enabled.
      **Done (round 4, S):** the real WaPOR, S1 and S2 headers were read on 2026-10-29. The reader refused every WaPOR and S1 file (PlanarConfiguration 2), now fixed; `raster/cogLayouts.ts` holds each real layout.
- [ ] **List the NEX-GDDP-CMIP6 bucket before the copy.** No session has
      listed `s3://nex-gddp-cmip6`, so the key layout, version suffixes, each
      model's variant, the HDF5 chunking and the `license` attributes are
      unverified. Durable fix: the operator runs `cmip6_delta.py plan` in
      us-west-2 (deployment.md § NEX-GDDP-CMIP6 (one-off)), records the result
      on #621, and pins each model's variant in `MODELS` and the register's
      table. Trigger: before the first `copy`, with the operator's go-ahead.
- [x] **The NEX-GDDP-CMIP6 caveat, verbatim.** The tech note the research
      cited (`NEX-GDDP-CMIP6-Tech_Note_4.pdf`) returns 404. Slice 4 built
      § 8 with a marked placeholder (`FUTURE_YIELD_CAVEAT.nasa` in
      `packages/engine/src/evidence/future.ts`), and its `futureYield` check
      holds every pack with § 8 from issue (no pack can even be drafted)
      until `text`, `url` and `readOn` are filled. Durable fix: find the
      current tech note, quote its engineering-use caveat word for word in
      that constant and in data-sources.md, with the URL and the date read.
      Trigger: before `FUTURE_YIELD=on` in production.
      **Done (2026-11-01):** § 5.1 *Recommended Use* of the NEX-GDDP-CMIP6 v2 Tech Note (May 31, 2025), quoted whole in `FUTURE_YIELD_CAVEAT.nasa` and data-sources.md § nex-gddp-cmip6, read 2026-11-01; the v1 note (now at `uploads/2024/03/`) has the same words. No `ENGINE_VERSION` bump: no run result moves.
- [x] **§ 8 has no Run button.** The future yield is queued by
      `POST /projects/:id/runs/:runId/future-yield` (an editor); the
      evidence report's § 8 says *Not assessed* until then but offers no
      control, and shows no job progress. Durable fix: a Run button and the
      job's state in § 8 of the draft report (EvidencePage.svelte, editors
      only, not on a frozen pack), with an e2e. Trigger: #621 round 3, beside
      the Scenarios tab picker.
      **Done (round 3, M):** `FutureYieldRun.svelte`, with the job's state from `GET …/future-yield`.
- [x] **FUTURE_YIELD isn't in Terraform.** Production stays off by
      default. Durable fix: a `future_yield_enabled` variable setting
      `FUTURE_YIELD` on the API and worker Lambdas (deployment.md
      § NEX-GDDP-CMIP6). Trigger: the copy holds every model's whole windows
      and the caveat is quoted.
      **Done (round 4, Q):** `future_yield_enabled` (default false) on the API, worker and assistant Lambdas.
- [ ] **The model list's skill screen.** The ten models (one per centre) are
      provisional. Durable fix: the hydrologist checks each model's historical
      winter rainfall cycle and its year-to-year variation over the Western
      Cape, and the register records the verdict. Trigger: before #621
      slice 4.
- [ ] **WaPOR's licence per dataset.** FAO's "unless specified otherwise in
      the metadata" exception is set per dataset, and reference ET
      (`L1-RET-M`) uses it (CC BY-NC-SA 4.0). Durable fix: the FAO email
      (#618 step 8a) asks FAO to confirm CC BY 4.0 for `L2-AETI-D` by name, and
      how they read the "promotion of a commercial enterprise" clause; the
      answer goes on #618 and the register row. Trigger: before
      `et_observations_enabled = true` with WaPOR.
- [x] **A refused WaPOR file is asked for again every hour.** `water-use/observed/pass.ts`
      re-requests a dekad file the reader refuses on each run (a few requests,
      never stopping). Durable fix: a refused marker with the file's ETag in
      `et/wapor-state.json`, cleared when the ETag changes. Trigger: before
      `et_observations_enabled = true`.
      **Done (round 3, N):** `refused` / `refusedUnits` marks with the ETag in `et/wapor-state.json`.
- [x] **The ET panel's empty state can't say why.** The route doesn't say
      whether the feature is off or the unit has no parcels linked, so the
      panel shows one message for both. Durable fix: `enabled` and a parcel
      count in `GET …/nodes/:nodeId/et-observed`, and a message for each.
      Trigger: the next change to the panel.
      **Done (round 3, N):** `enabled` and `parcels` in the route, one message per case.
- [x] **No engine test pins the irrigation the ET check reads.** The check takes
      the irrigation reaching the crop as F·G/D (model.md §2.10o), which
      equals e·G only while `demand` = F/e + Σ object demand. Durable fix: a
      `runModel` test with demand objects, a drought restriction and a short
      dam that asserts it. Trigger: the next engine round.
      **Done (round 3, O):** `run.irrigationReachingCrop.test.ts`; the identity holds.
- [x] **SSEBop's dekads show only in the ET panel's CSV.** Each source is
      compared on its own, but the panel draws WaPOR only. Durable fix: a
      source switch in the panel. Trigger: #623 step 6.
      **Done (round 3, N):** a WaPOR / SSEBop switch in the panel.
- [x] **Radar moves the dam check's average difference.** S1 views count in
      the bias and the share within ±10 % (never in a flag), and wind makes
      radar read low. Durable fix: an optical-only figure beside the summary
      (`compare.ts`). Trigger: before `dam_s1_mode = "on"` (S1 rows exist since
      round 3).
      **Done (round 4, P):** an optical-only figure beside the summary; radar stays in the average, since it covers cloudy days.
- [x] **The chart's hollow points have no unit test.** `hollow` (the radar
      rings) is covered only by `non-text-contrast.spec.ts`. Durable fix: a
      chart unit test for it. Trigger: the next change to the chart.
      **Done (round 4, R):** `pointMarks` / `swatchFill` in `charts/series.ts`, unit-tested.
- [x] **SSEBop isn't range-readable.** Each dekad is a ~93 MB zip, not a COG,
      and is far over the fetcher's 4 MB cap. Durable fix: #623 step 6 picks a
      bounded whole-file pass (one file a dekad, clipped at once) or an
      operator reference load. Trigger: FAO declining WaPOR, or the second
      opinion being wanted.
      **Decided (round 3, N):** a bounded whole-file pass (data-sources.md § ssebop-eta); the build is its own item below.
- [ ] **SSEBop's pass isn't built.** The decision and design are in
      data-sources.md § ssebop-eta. Durable fix: the bounded whole-file pass
      as described there (a streamed read capped to SSEBop's prefix, a
      zip/inflate reader, pass and state, the tick loading `ssebop`, Terraform
      mode and alarms, a synthetic zip fixture). Trigger: FAO declining WaPOR
      (#618 8a), or the hydrologist asking for a second opinion.
- [ ] **A refusal mark on a file with no ETag lasts only until the re-check.**
      Such a file can't be told from a rewrite, so the 30-day re-check reads
      it again in full. Durable fix: none while FAO's bucket sends ETags.
      Trigger: a new ET source.
- [x] **Measuring S1 agreement shows radar to users.** One flag both runs the
      S1 pass and loads `s1` rows, so radar shows on the panel and farm card
      while it is being measured. Durable fix: a measure-only stage (the
      fetcher runs the pass and logs `dams_s1_agreement`, the worker skips
      loading `s1`), then load `s1` only for dams that pass, from
      `dams/s1-agreement.json` (#624 open question 3). Trigger: before
      `dam_s1_mode = "on"` in production.
      **Done (round 4, P):** `dam_s1_mode` = off / measure / on; `on` loads `s1` only for dams that pass, withholding the rest (283).
- [x] **A dam across a 1° tile edge never gets a clear radar view.** Each
      tile sees part of it and the pass keeps the better one, so the share
      seen stays under 90 %. Durable fix: merge same-date views from adjacent
      tiles before summing. Trigger: the first real dam on a whole-degree
      line, or a dam whose radar rows are always partial.
      **Done (round 4, R):** one date's views are joined across tiles on the same grid (`wofs/merge.ts`), for WOfS, S2 and S1.
- [ ] **Sentinel-2's § 7 rule and the "Either satellite" order are
      provisional.** Wet at 8 pixels of 100 m², dry at no water with ≥ 99 %
      clear; Sentinel-2 before WOfS. Durable fix: the hydrologist confirms or
      changes them; a change ships as `dam-obs-3` with a new report version.
      Trigger: before the first issued pack with Sentinel-2 dates.
- [ ] **Sentinel-1 radar isn't in § 7.** Durable fix: once the agreement
      report passes the ≥ 85 % bar on real dams, decide whether radar gets a
      context-only row (a new counting version, report version and
      `reproduce:pack` check). Trigger: S1 turned on in production.
- [x] **The Copernicus credit text is defined twice.** The engine's
      `SENTINEL_CITATION` and the backend's `dams/observed/upstream.ts`
      `SENTINEL_ATTRIBUTION`. Durable fix: `upstream.ts` imports the
      engine's. Trigger: the next change to the credit wording.
      **Done (round 4, R):** `packages/engine/src/evidence/sentinelCredit.ts`, imported by the backend.
- [x] **§ 8's Run board has no Cancel.** A real 10-model run is about 40
      runs. Durable fix: a cancel route for `future_yield` and
      `climate_factors` jobs through `app_cancel_job`, and a Cancel button on
      the board. Trigger: before `FUTURE_YIELD=on` in production.
      **Done (round 4, Q):** cancel routes and buttons for `future_yield` and `climate_factors` (284); see the open item on cancelling mid-run.
- [ ] **The future climate picker shows one model at a time.** A hydrologist
      can't pick a median across models as one scenario. Durable fix: decide
      with the hydrologist whether a median case belongs in the factor table
      (an engine method question). Trigger: the hydrologist's screen of the
      ten models.
- [x] **A cancel can't stop § 8's runs once they've started.** `runFutureYield`
      and its `onCase` are synchronous, so the handler can't check for a
      cancel between cases; a cancel during the ~40 runs takes effect after
      them, before the write. Durable fix: an engine variant that yields
      between cases, so the handler checks after each case and reports real
      progress. Trigger: the next engine round, before `FUTURE_YIELD=on` with
      ten models.
      **Done (follow-ups, T):** engine `futureYieldSteps` (generator) under `runFutureYield` and `runFutureYieldAsync`, same result; both jobs check after each model read and each case, with real progress.
- [x] **A repeated cancel says `cancelled: true` for a job already dead.**
      `cancelled` is `status === 'dead' || 'running'` on the yield, future
      yield and climate factors routes. Durable fix: `app_cancel_job` reports
      whether this call changed anything, and the three routes use it.
      Trigger: the next change to `app_cancel_job`.
      **Done (follow-ups, T):** `app_cancel_job_outcome` (285) says whether the call changed the job; `app_cancel_job` wraps it; the three routes answer `cancelled` from it.
- [x] **A dam near the 85 % bar can flip radar on and off.** Its `s1` rows
      are withheld and reloaded each time its agreement crosses the bar.
      Durable fix: hysteresis (stop below 80 %, start at 85 %) if the
      hydrologist sees flapping. Trigger: a real dam whose
      `dams_s1_agreement` rate sits within a few points of the bar for weeks.
      **Done (follow-ups, U):** `s1Shows` starts at 85 % and keeps a shown dam down to 80 % (`S1_AGREEMENT.keepBar`), its previous state read from its `s1` load mark (no migration).
- [x] **Off-mode withholding relies on the status file.** With
      `dam_s1_mode = "off"`, the worker withholds radar only for keys still in
      `dams/s1-status.json`; if that file is gone, loaded rows stay. Durable
      fix: also withhold for `s1` load marks with no status entry. Trigger:
      deleting the s1 handover files after radar was on in production.
      **Done (follow-ups, U):** the tick also withholds every `s1` mark still shown that the status doesn't list, when the stage or agreement no longer allows it.
- [x] **Views from two UTM zones aren't joined.** A dam across a zone line
      (S2 or WOfS) gets only the better view, since the grids don't share
      pixels. Durable fix: resample one view onto the other's grid before
      joining. Trigger: a traced dam near a zone line whose clear views stay
      under 90 %.
      **Done (follow-ups, V):** other-zone views fill the base's gaps by nearest neighbour through `raster/utm.ts`'s new inverse (`merge.ts lookupOn`; architecture.md § Dam observations).

## Billing (issue #641)

Phase 1 (shadow mode) is in [billing.md](./billing.md); the later phases
are #641's checklist. Open items from building it:

- [ ] **Phase 4 legal: drafted, not live** (#821's "Phase 4 legal").
      [legal/billing-terms-draft.md](./legal/billing-terms-draft.md)
      proposes Terms §8, the privacy notice's billing parts and the checkout
      disclosures and consent tick, each beside the current text with its
      counsel question (2026-11-24, docs only). Left: counsel's answers
      (its § 6), then the live text, the consent tick and its record (a
      migration), the `LEGAL_VERSION` bump with its re-acceptance entry and
      translation (its § 5). ~~The gap it found: deleting an account
      neither cancels a live Stripe subscription nor deals with the Stripe
      customer (its § 3, §7).~~ *Done (round 2026-11-24 r2): deleting an
      account, or a team, cancels its live provider subscriptions first
      and refuses if it can't; the Stripe customer and invoices are kept as
      the tax record (billing.md § Deleting an account; counsel's § 6 items
      9 and 13 remain).* Trigger: before the first charge
      (`BILLING_PROVIDER=stripe`), with Gates A, C and D.
- [x] **A checkout started during an account's deletion can still charge.**
      Deleting an account or team expires its customer's open Stripe
      Checkout sessions and re-checks its live subscriptions inside the
      deleting transaction (round 2026-11-24 r2), but a session started in
      another tab after the expiry and paid after the delete commits makes
      a subscription for an account that is gone; the webhook answers it
      `unknown_account` and the card is charged. Durable fix: the webhook,
      on a live subscription event for an unknown account whose metadata
      names one of ours, cancels it at Stripe (now, no proration) and
      refunds its first invoice, logged; a webhook test with faked Stripe
      HTTP. Trigger: before the first charge (`BILLING_PROVIDER=stripe`).
      *Done (round 2026-11-24 r3): the webhook cancels such a subscription
      at Stripe now and refunds its first invoice (`subscription_create`)
      only when that was paid within 4 days (Stripe's 3-day retries plus a
      day), once across redeliveries (an idempotency key per payment),
      answering `503` so Stripe retries when either fails; an already-ended
      one with an older first invoice (a late event about a used
      subscription) is left alone, `orphan_skipped_old`; only a subscription
      carrying this deployment's `BILLING_ENVIRONMENT` tag is touched, so a
      staging deployment sharing the Stripe account never refunds
      production's; the event row records `orphan_pending` then
      `orphan_refunded` or `orphan_skipped_old` (352; billing.md § The
      route, "An orphan", and § Deleting an account).*
- [x] **An orphan that can't be cancelled or refunded was only a log line.**
      If every redelivery of an orphan's event fails for Stripe's 3 days,
      the row stays `orphan_pending` and the customer keeps paying.
      *Done (round 2026-11-24 r5): the `billing-orphan-failed` alarm pages on
      the webhook's first `orphan_failed` line (essential tier, with
      `billing_provider = "stripe"`), and the billing report opens with every
      row still pending past the 3 days, read as the schema owner, so not on
      logs (deployment.md § Billing alarms). Not the job tick: `billing_event`
      is owner-only and the tick runs as `water_app`, so that would need a
      migration (a SECURITY DEFINER listing and an operator email from the
      tick), left for when a proactive non-log signal is wanted.*
- [x] **The Plan page's "Compare plans" could link the public pricing
      page.** `/welcome/pricing` (Phase 4) now shows the three plans side by
      side; the Plan page (`PlanUsage.svelte`) and its Compare plans links
      (assistant panel, live-catchment note) still go to `/account/plan`.
      Durable fix: a "See all plans" link on the Plan page to
      `/welcome/pricing`, once its owner settles where comparing plans
      lives. Trigger: the Plan page's next change.
      *Done (round 2026-11-24): the Plan card ends with **See all plans**
      to `/welcome/pricing` (ui.md § Plan and usage). The Compare plans
      links stay on `/account/plan`, where Upgrade is.*
- [ ] **The pricing page's Afrikaans has no native review.** Written by the
      i18n-translator and checked by the i18n-checker (2026-11-24); terms to
      put to the client's reviewer: "lewendig" for live, "gepubliseerde
      bladsye vir boere" for published farm views, "assistenttoelaag".
      Trigger: the next Afrikaans review round.
- [x] **The pricing page doesn't mention the reverse trial.** Done
      2026-11-24: Pro's "14 days of Pro free … no card needed" line, its
      number from `PLAN_FIGURES`' `trialDays` (pinned to `plan.trial_days`),
      shown only in a build with `PUBLIC_REVERSE_TRIAL=true`, which the
      operator sets with `REVERSE_TRIAL` (billing.md § The pricing page and
      the trial).
- [ ] **Drop the 4-argument `app_assistant_charge`.** Migration 324 keeps
      it as a wrapper (charged as unpriced) so a backend released before
      324 keeps charging during the rollout. Durable fix: a forward
      migration that drops it, after checking nothing calls it
      (`grep -rn app_assistant_charge backend/src`). Trigger: the
      `backend@` release carrying 324 is in production and no older
      backend can be rolled back to.
- [ ] **Re-check Haiku 5.5's price before it runs.** `assistant/pricing.ts`
      prices it flat; the Anthropic API prices Haiku 5.5's prompts over
      100,000 tokens higher (Pricing, Long context pricing). Durable fix:
      read the Anthropic API's price tiers for the model id the deployment
      calls and price the long-prompt tier in the table and its test. Trigger:
      `assistant_free_model_id` (or any setting) pointing at Haiku 5.5.
- [ ] **Drop the 8-argument `app_assistant_begin`.** Migration 336 keeps
      264's form as a wrapper (no price, no Free day or pool) so a backend
      released before 336 keeps beginning turns. Durable fix: a forward
      migration that drops it once nothing calls it. Trigger: the
      `backend@` release carrying 336 is in production and no older
      backend can be rolled back to.
- [x] **The Free day resets at UTC midnight, not 00:00 SAST** (done 2026-11-24,
      `337_assistant_sast_day.sql`). #641 states SAST; 336 had used the UTC
      day. 337 keys `assistant_day_usage.day`, the reservation's `day` and
      the pool's pacing on the SAST day and waits the day's refusals to
      00:00 SAST; every month stays UTC, as `assistant_usage`'s
      ([billing.md § Assistant dollar caps](./billing.md#assistant-dollar-caps)).
- [x] **A team admin can't raise the member share.** 336 adds
      `billing_account.assistant_member_max_pct` (50) but no route or page
      sets it. Fixed in round 8: `app_team_set_assistant_share` (339), `POST
      /teams/:id/plan/assistant-share` (team admins; 404 to anyone else) and
      *Assistant share* in the team's Plan card
      (`billing/assistantShare.db.test.ts`, the e2e case in
      `billing-seats.spec.ts`).
- [x] **The assistant panel has no meter for the dollar caps.** The panel
      maps the four codes (round 7: the server's words, when it's back, the
      box closed until then) and, since round 8, offers *Compare plans* on
      Free's day and month from the 429's `params.plan` (ui.md § Assistant),
      but has no "questions left today" meter. Durable fix: the meter from
      the account's median turn cost (the status would need the Free day's
      dollars left), with an e2e case in `e2e/tests/assistant.spec.ts`.
      Trigger: before `BILLING_ENFORCED` is on.
      *Done (2026-11-24): `350_assistant_day_meter.sql`
      (`app_assistant_day_meter`) gives the status a `day` (Free's or the
      trial's SAST day left, Free's messages left, the trial's whole
      allowance left, the account's median question over 30 days), and the
      panel says "About N questions left today …" as an estimate
      (billing.md § Assistant dollar caps, ui.md § Assistant;
      `dollarCaps.db.test.ts`, `reverseTrial.db.test.ts`,
      `chat.svelte.test.ts`, `AssistantPanel.test.ts`, `assistant.spec.ts`).
      Since 2026-11-24 (operator decision) the median is the person's own
      questions, not the account's (`351_assistant_day_meter_own_median.sql`),
      so no viewer reads the account's typical spend.*
- [x] **Terraform doesn't set the dollar-cap settings.** The assistant
      Lambda ran on the code's defaults ($0.30, 20 messages, a $30 pool),
      and the production check didn't require `ASSISTANT_FREE_*`.
      Durable fix: variables in infra/variables.tf passed in
      infra/assistant.tf, and #641's assistant budget raised to $30 pool +
      $15 × paid seats + a margin. Trigger: before `BILLING_ENFORCED` is on.
      *Done (#641 round 8): `assistant_free_usd_per_day`,
      `assistant_free_messages_per_day` and
      `assistant_free_pool_usd_per_month` set them on the assistant Lambda;
      `assistant_budget_monthly_usd` defaults to $100 (50 M weighted tokens
      deployment-wide), and the plan refuses a pool past the budget or the
      deployment-wide cap (infra/tests/assistant.tftest.hcl); the
      assistant's production check now requires all three.*
- [x] **Trials have no caps of their own.** Done (round 9, #641): 342's
      `app_assistant_begin` gives a reverse trial $2 in all and $1 a SAST
      day (`assistant_trial_cap`, `assistant_trial_daily_cap`), still in the
      Free pool (billing.md § The reverse trial).
- [ ] **The reverse trial: what 342 left** (round 9, #641). Built and off
      (`REVERSE_TRIAL` and `BILLING_ENFORCED`). Done: (1) **buying Pro during
      a trial** (round 10, 344): checkout accepts an account whose live row
      is a reverse trial, and `app_billing_apply` ends the trial (`expired`,
      logged as an `expire` by `checkout`) in the transaction that writes the
      paid row (billing.md § The reverse trial), and its UI half (round
      2026-11-24, 349): the plan JSON's `subscription.reverseTrial`, and
      the Plan page offers Upgrade, not Manage billing, while the trial is
      live (`plan.ts` `billingActions`); ~~(2) the banner 3 days before the
      end~~ (round 2026-11-24, 349: on the Plan page and in the workspace
      header, `billing/trialEnding.ts`, from the project's `planTrialEnd`;
      the email is 346's). Still to do:
      ~~(3) the live-catchment picker at the end and pausing the others~~
      (345's picker and 341's pause after the 14-day grace, which a trial's
      end starts like any lapse); ~~(4) the assistant panel's
      words for `assistant_trial_cap` and `assistant_trial_daily_cap`~~
      (done 2026-11-24: `DOLLAR_CAP_CODES` lists them, so the panel shows the
      server's words and when they're back, with no Compare plans; ui.md §
      Assistant); ~~(5) the abuse report's
      "reverse trial → paid within 30 days" from `billing_grant_log`'s
      `reverse trial` grants~~ (done: `reverseTrialToPaid` in
      `billing/metrics.ts`, billing.md § Metrics and the abuse report); (6) whether to key `reverse_trial_claim` with an
      HMAC under a server secret rather than a bare SHA-256 (a bare hash can be
      tested against a known address; an HMAC needs a secret kept for good, or
      the claims stop matching); operator decision.
- [x] **Every turn's begin sums the month's dollars.** 336's
      `assistant_dollars_spent` scans the month's `assistant_usage`, today's
      `assistant_day_usage` and every reservation, and the pool calls
      `assistant_pool_account` once per account, all under the
      deployment-wide `assistant_usage:all` lock that serialises begins
      (264). Correct, and fine at launch's size; it is the slow path as
      accounts grow. Durable fix: a per-month pool counter row the charge
      updates, read in O(1), not a wider lock; a `perf-db` budget on begin
      to pin it. Trigger: begin latency visible in the assistant's p95, or
      a few hundred active Free accounts. Done (2026-11-25, 361): per-account
      month and pool month/day counters kept by triggers on the counted
      tables, read in one statement with the reservations in flight; the
      deployment lock unchanged, one counter lock for exactness (not
      per-account: two writers could take the shared pool rows in opposite
      orders and deadlock)
      (billing.md § The counters; `monthCounter.db.test.ts`,
      `begin.db.perf.test.ts`).
- [x] **Webhook events apply in arrival order.** `app_billing_apply` (326)
      ignores the payload's `eventCreated`, and Stripe doesn't guarantee
      delivery order, so an older `customer.subscription.updated` arriving
      after a newer one overwrites the newer state. Durable fix: keep the
      applied event's time on `subscription` and skip an update older than
      it (a forward migration redefining `app_billing_apply`), with a DB test
      delivering two updates out of order. Trigger: before `BILLING_PROVIDER`
      is set to `stripe` in production. Done (round-2026-11-23/r3-gates,
      327): `subscription.last_event_at`, an older update is `stale`, an
      equal time or none applies in arrival order, a delete is never stale
      (billing.md § Event order; `apply.db.test.ts`).
- [x] **Nothing purges `billing_event`.** Every webhook event's row stays
      (indexed on `received_at` for a purge). Durable fix: a job that deletes
      rows older than Stripe's redelivery window plus a margin (Stripe
      retries for up to 3 days; keep 90), and docs/security.md's retention
      row says so. Trigger: `BILLING_PROVIDER=stripe` in production. Done
      (round-2026-11-23/r3-gates, 327): the job tick's
      `app_purge_billing_events` deletes rows past 90 days, refusing under 4
      (billing.md § Retention; `apply.db.test.ts`).
- [x] **STRIPE_SECRET_KEY has no way into the API Lambda yet.** Checkout and
      the portal read it (billing/provider.ts), and the production check
      refuses `stripe` without a live key, but neither infra-secrets nor
      Terraform carried it. Done (round-2026-11-23/r4-secrets): Terraform's
      `billing_provider` (default `manual`) replaces the hard-coded value,
      and with `stripe` the sops keys `stripe_secret_key` and
      `billing_webhook_secret` go into the API's runtime secret (left out
      under `manual`; the backend reads them only with `stripe`). Plan
      refuses `stripe` without both or with a test key. What's left is the
      operator's: deployment.md § Turning on Stripe (the account, the
      restricted key, the endpoint, sops, the switch).
- [x] **Checkout sells one seat and no trial.** Done (round 2026-11-23,
      #641): Team's checkout takes `seats` (3 to 50), sold as a second line
      item at the extra-seat price, through the mock and the normaliser to
      `subscription.seats`; checkout sells no trial, by decision (Pro's is
      the Phase 2 reverse trial, Team's a staff grant on request;
      billing.md § Team seats at checkout, § Trials).
- [x] **Team can't change its seats after checkout.** Done (round 5,
      #641 Phase 5): `POST /teams/:id/plan/seats` and the team plan page's
      *Change seats* control; Stripe updates, adds or removes the
      extra-seat item with `create_prorations` (Stripe's default, for the
      operator to confirm), and the webhook brings the seats back
      (billing.md § Changing a Team's seats). Was: The Customer Portal
      can change an existing item's quantity, but a Team bought at the 3
      included seats has no extra-seat item to change, and the portal can't
      add one (it adds only dashboard Prices, and ours are inline). Durable
      fix: a `POST /teams/:id/plan/seats` that updates the subscription's
      extra-seat item through Stripe's API (adding it when absent,
      `proration_behavior` decided with the operator), and the plan page's
      seat field kept for a live Team. Trigger: a paying Team asks for
      another editor seat.
- [x] **Team's seat field starts at the included seats.** The team plan
      page's seat field opens at Team's 3 included seats, not at the team's
      current editor count, so a team with more editors than that checks out
      fewer seats than it uses unless the admin raises the number.
      Durable fix: `AccountPlan` (`GET /teams/:id/plan`) carries the team's
      member or editor count, and the field starts at the larger of that and
      the included seats. Trigger: a team with more editors than included
      seats checks out. Done (round 5, 332): `app_account_plan` returns
      `team.editorCount` (distinct editors and owners, team and direct), and
      the field starts at the larger of it and the included seats, with
      *This team has N editors.* (billing.md § Billing interval and editor
      count; `interval.db.test.ts`, `plan.test.ts`).
- [x] **`subscription` records no billing interval.** Neither the
      webhook's normalised event nor `app_billing_apply` keeps whether a
      subscription is monthly or annual, so the plan page can't show
      what a Team with extra seats pays. Durable fix: an interval column on
      `subscription` (a forward migration), written by `app_billing_apply`
      from the normalised event (the normaliser, `provider/stripe.ts`, reads
      it from the subscription item's price, `recurring.interval`, and the
      mock sends it), and the plan page's total worked out from it and
      `seats`. Trigger: the plan page needs to show a subscription's
      total. Done (round 5, 332): `subscription.billing_interval`, written
      by `app_billing_apply` from the normaliser's `interval` (the items'
      `recurring.interval`; the mock sends it), and the plan page's total
      (*R 3 497.00 a month for 5 editor seats*; none without an interval)
      (billing.md § Billing interval and editor count).
- [x] **No Lambda route for the operator's billing commands.** The staff
      grant and the abuse report run as the schema owner, which production
      reaches only from a temporary instance inside the VPC
      (deployment.md § Runbooks 21 and 22, infra/README.md § Database access
      and recovery); the read-only checks can't write and refuse rows with an
      email. Durable fix: fixed, named migrate-Lambda events for a grant, a
      revoke and the report's counts (no SQL in the event, the report
      redacted as the script prints it), like the read-only checks. Trigger:
      the first staff grant or monthly report in production.
      **Done (round 5, issue #641):** the migrate Lambda's owner actions
      `billing-grant`, `billing-revoke`, `billing-grants`, `billing-report`
      and `authority-confirm` (`backend/src/ops/ownerActions.ts`), run
      through `.github/workflows/billing-admin.yml` in the `production`
      environment (deployment.md § Owner actions; runbooks 17, 21 and 22
      keep the SQL as a fallback). The workflow takes ids only (the repo is
      public); `billing-account`, the address lookup, is the operator's
      direct invoke only.
- [x] **No seat limit and no invoices for a business.** **Done (round 6,
      issue #641):** a Team's editor seats are enforced by `334_team_seats`
      (`402 plan_limit`, off unless `BILLING_ENFORCED=true`; billing.md §
      Team seats), and the operator issues a B2B Stripe invoice with a PO
      number (`pnpm dev:billing:invoice`, the `billing-invoice` owner action,
      direct invoke only; billing.md § B2B invoices).
- [x] **Free's live catchment: what 338 left** (issue #641 round 8,
      2026-11-24). `338_live_catchments` refuses a second live catchment on
      Free when `BILLING_ENFORCED=true` (billing.md § Live catchments
      (Free)). Done in round 9 (340_live_catchment_gaps): ~~(1) the Plan
      page's "live catchments 1/1"~~ (`usage.liveCatchments`); ~~(3) a
      project moved to another billing account isn't checked~~
      (`project_move_live_guard`); ~~(5) the settings save bar and Publish
      to farmers show the refusal as an error~~ (`LiveLimitNotice` in both);
      ~~(7) a copy or import with automatic runs on makes another live
      catchment~~ (it starts with them off, `autoRunsOff` in the answer).
      Done in round 10: ~~the picker on the Plan page~~ (345, `POST
      …/plan/keep`, the *Live catchments* card), ~~a workspace banner on
      a paused catchment~~ (`project.planPausedAt`, the header's notice) and
      ~~the owners' email when the grace starts and when the pause lands~~
      (346, billing.md § Plan emails). Done in the 2026-11-24 round:
      ~~(4) the abuse report's "share at the live-catchment limit"~~
      (`live_catchments` in the report's Free limit shares, from 338's
      count); ~~(6) *Compare plans* always opens the person's own Plan
      page~~ (every link goes through `billing/planLink.ts` `planHref`: a
      team catchment's team plan, else the person's own); ~~(8) the copy and
      import dialogs don't show the API's `autoRunsOff`~~
      (`AutoRunsOffNotice` in both done states, with *Compare plans*;
      billing.md § Live catchments (Free)); ~~the empty list's *Start from
      an example* ignores it~~ (round 2: the card holds with the same line
      and *Open the example*, `opensStraightAway` in `projects/example.ts`;
      ui.md § Project list). Nothing left.
- [x] **Compare plans sent a team catchment's non-admins to a plan page
      they can't open** (2026-11-24 round 2). Round 1 pointed every *Compare
      plans* link at `/teams/:id/plan` for a team catchment, but only a team
      admin reads it (`app_billing_account_readable`; 404 to a member, a
      viewer and a direct member outside the team). Done: the full project
      payload's `team.role` (the caller's `app_team_role`, null outside the
      team) and `billing/planLink.ts` `planLink`: a team admin gets the
      team's plan, anyone else in a team catchment the public price list
      with "This catchment is on *team*'s plan: ask a team admin to change
      it." (billing.md § Who the plan belongs to). Not their own plan: the
      catchment bills to the team, so it wouldn't help. Round 3: the
      assistant panel's cap note shows that line beside its *Compare plans*
      too (it had only the link's address changed; ui.md § Assistant).
- [ ] **Free's verified-email gate: what 343 left** (issue #641 round 9,
      2026-11-24). `343_free_email_gate` refuses the assistant and switching
      a feed on, on Free, to an unverified or disposable-domain address when
      `BILLING_ENFORCED=true` (billing.md § Verified email on Free). Still to
      do: ~~(1) sign-up and an email change refuse a disposable address~~
      (done in round 10: `400 signup_disposable` and the re-verified email
      change, 347; billing.md § Verified email on Free); ~~(2) the reverse trial calls `isDisposable` before granting~~ (done at
      round 9's merge: `disposable`, nothing claimed); ~~(3) the list's monthly refresh is by hand~~ (done in round 10:
      `.github/workflows/disposable-domains.yml` runs `pnpm
      gen:disposable-domains` monthly, refuses a size change past ±20 %,
      and, since it may not open a PR itself, pushes a branch and opens an
      issue that links to one; data-sources.md § disposable-email-domains);
      ~~(4) the abuse report's "disposable rejections" count~~ (done in
      round 10: each refusal is logged with no address and counted per SAST
      day in `email_gate_refusal`, 348; billing.md § Metrics and the abuse
      report); (5) other
      live operations (alert rules, automatic runs, publishing) aren't gated:
      #641 names the assistant and live feeds only, so (5) stays open by
      design.
- [x] **The email change's taken address reused sign-up's email** (#821,
      round 10). Changing an account's address to one that already has an
      account mailed its holder sign-up's "Someone tried to create an
      account" text. Done (2026-11-24 round): its own email,
      `emailChangeTakenMail` (`email_change_taken`, `mail.changeTaken.*`,
      Afrikaans through the translator and checker agents): what was asked,
      that nothing changed on either account, sign in or reset the password
      (or confirm, for an account never confirmed) if it was them, ignore it
      if not, never naming the account that asked; same answer, limits and
      timing for the requester (security.md § Changing the email address).
- [ ] **`billing-invoice` can't reach Stripe from the migrate Lambda.** The
      migrate Lambda has no `BILLING_PROVIDER=stripe`, no key and no route to
      Stripe, so the action answers `billing_unavailable`
      (`backend/src/lambda-migrate.ts`). Durable fix: give the function the
      provider's settings, `STRIPE_SECRET_KEY` in its runtime secret
      (`RUNTIME_SECRETS.migrate` in `backend/src/config/runtimeSecrets.ts`
      and `infra/secrets.tf`, only while billing is `stripe`) and a route
      out: put its `vpc_config` on the Stripe egress module's subnets and
      HTTPS-out group, as the API's is (`infra/egress.tf`, deployment.md §
      Stripe egress). Trigger: the first B2B order.
- [x] **The API Lambda can't reach api.stripe.com.** It runs in the private
      VPC, which has no internet gateway and no NAT (`infra/network.tf`).
      Done (round 7): `stripe_egress_enabled` (off by default; plan refuses
      `billing_provider = "stripe"` without it) adds a NAT gateway to the
      private VPC and two subnets of the API's own routed through it, plus an
      HTTPS-out security group on the API only; RDS and the other Lambdas
      keep the route-less subnets (`infra/modules/stripe-egress/`,
      deployment.md § Stripe egress, about $45 a month in af-south-1).
      Left open: a security group can't name a host, so the API may reach
      any HTTPS host through it. Durable fix if that matters: a small Lambda
      outside the VPC that makes only the provider calls, invoked through a
      Lambda interface endpoint (cheaper, and the private VPC keeps no route
      out), at the cost of a backend transport change and a second deploy
      artifact. Trigger: a security review that wants hostname-level egress,
      or the NAT's cost becoming an objection.
- [x] **Paying a B2B invoice doesn't grant the plan.** **Done (round 7,
      335_invoice_grant):** a staff-tool invoice's `invoice.paid` grants the
      invoiced plan, seats and period through `app_billing_apply`, once,
      refusing what doesn't check out as a logged `conflict` (billing.md §
      B2B invoices). An invoice sent from Stripe's dashboard, without our
      metadata, is still granted by hand (runbook 21).
- [x] **One refused invite leaves all of a person's invites pending.**
      Done (2026-11-25, 360): `app_accept_invites` takes each invite in its
      own exception block (360_accept_invites_each.sql), so with no invite
      named a `plan_limit` refusal leaves only that invite pending and the
      rest are accepted; one invite named (the Invitations page) still
      refuses with 402. `markVerified`'s savepoint and `isPlanLimit` went
      with it; test in `billing/teamSeats.db.test.ts`.
      `markVerified` (`backend/src/auth/email-routes.ts`) runs
      `app_accept_invites` in one savepoint, so when one invite would pass a
      Team's seats the others (to other teams or projects) stay pending too.
      They can still accept each on the Invitations page. Durable fix: a
      savepoint (or an exception block) per invite inside
      `app_accept_invites`, a forward migration, so only the refused one
      stays pending. Trigger: `BILLING_ENFORCED` turned on.
- [x] **`findInvoice` reads only the newest 100 invoices.** It lists a
      customer's invoices with `limit: 100` and no paging
      (`backend/src/billing/provider/stripeApi.ts`), so an older invoice made
      under the same key isn't found and a retry past Stripe's 24-hour
      idempotency window could issue a second one.
      Durable fix: page with `starting_after` until found or exhausted, or
      search by metadata (Stripe's invoice search). Trigger: a customer
      with near 100 invoices.
      Done (2026-11-25): it pages with `starting_after` until found or
      `has_more` is false, capped at `FIND_INVOICE_MAX_PAGES` (20 pages,
      2,000 invoices), past which it logs `stripe_invoice_lookup_too_many`
      and refuses with `invoice_pages` instead of making one. List paging,
      not invoice search: search is eventually consistent and Stripe says
      not to use it for read-after-write (docs/billing.md § B2B invoices).

## DB tests share the mail outbox (2026-10-02, PR #360)
- [x] **Guard pending notices as db-setup.ts guards pending jobs.** The
      tick sends every pending `pack_notice` (133), `erratum_notice` (153)
      and `alert_delivery` (051) in the shared test database, so a notice
      one DB test file left behind landed in the next file that ticked
      (alerts.db.test.ts got a "pack withdrawn" mail from
      write-routes.db.test.ts, CI run 37010696949). Done (fix/r4-sec-access):
      `pendingJobs.ts assertNothingPending` (db-setup.ts) now fails a file
      that leaves a pending, sending or digest-waiting notice of any kind
      and settles it; `helpers.ts settlePendingNotices` settles all three
      queues. A run of every DB file that touches packs, alerts, errata,
      ticks or sweeps (76 files) found two more leakers, now fixed:
      pack-share.db.test.ts (two pack notices) and alerts.db.test.ts (a
      digest-waiting delivery from the daily-cap test).

## One-line names (issue #385, 2026-10-02)

Model names (nodes, crops, boreholes, demand objects, schedule labels) are
one line since migration 189 (api.md § Model data). Left, found on the way:

- [x] **Map feature names.** `map_feature.name` (`backend/src/geo/routes.ts`
      `Name`, the GeoJSON upload's `featureName`, the river loader) still
      takes line breaks and control characters, and the Map draws them as
      labels. Start and Divide already propose such a name on one line
      (`oneLineName`). Durable fix: the same `hasNameControlChars` refusal on
      the feature routes, `oneLineName` in the GeoJSON and river readers (bulk
      paths), and a migration cleaning stored feature names. Trigger: next
      work on the map's feature routes. **Done 2026-10-03:** the
      feature routes' `Name` (create, rename, split, a reviewed import row)
      and the delineation accept refuse them; the GeoJSON reader, the river
      loader and a reach added to a project clean them (`featureNameOf`);
      the map's sheets send `oneLineName`d names; migration 192 cleans stored
      feature and reach names and adds `map_feature_name_one_line` and
      `river_reference_name_one_line` (`geo/featureNames.db.test.ts`). On
      the way: Divide named a unit's own sub-catchment parcel
      `<unit>: own sub-catchment` cut to 200 characters, past the column's
      100, so a unit name over 82 characters made the apply fail with 409
      "violates a data rule"; it is cut to 100 now (`divide.db.test.ts`).
- [x] **A scenario's borehole may have a blank name.** The engine's
      `borehole.add` check (`scenario/ops.ts` `BOREHOLE_FIELDS.name`) takes
      0–200 characters where PUT /model needs 1–200, so a scenario can add a
      borehole the model schema would refuse. Durable fix: `nameOf(1, 200)`
      there, checking the stored scenarios first. Trigger: next work on
      scenario ops. **Done 2026-10-03:** `nameOf(1, 200)`; the scenario
      editor already refused a blank one (`ops.ts` `buildOp`), so only an
      API caller could store it. Stored ops aren't re-checked when a
      scenario runs (only on create and on an ops update), so a stored
      scenario with a blank one still runs and stays as it was (its
      `ops_sha256` pins those bytes); nothing is deployed yet.

## Two-step sign-in (issue #282)

Built 2026-10-01: TOTP (RFC 6238) with ten recovery codes, the two-step
sign-in, `amr` in the session, and the requirement for project owners, team
admins and assessors at the route (security.md § Two-step sign-in). Codes
by email as a second factor, beside or instead of the app, built 2026-10-08
(206_mfa_email_code.sql; security.md § Two-step sign-in → Code by email);
`LEGAL_VERSION` 2026-10-08 covers it with the opt-in requirement and
recovery, in the one combined change (legal-status.md, 2026-10-08). Open:

- [x] **Opt-in per project and team** (operator decision, 2026-10-08,
      replacing the role-based requirement of 2026-10-01). Owners' and team
      admins' actions, and a run's sign-off, need it only where the project
      or its team turns it on (`project.require_mfa`, `team.require_mfa`,
      204_mfa_opt_in; off by default); publishing to farmers, deciding an
      application, endorsing a baseline, recording a registration check and
      signing, issuing and withdrawing an evidence pack always do. Turning
      it on needs the person's own second factor. So the 2026-10-01
      decision below (every signer of a run) now holds only where the
      project requires it; a pack's signers always.

- [x] **No app-wide prompt yet** (done 2026-10-01). A banner on the
      workspace (`layout/MfaBanner.svelte`, from `GET /auth/mfa`
      `required && !enrolled`, and from any `403 mfa_required`) links to the
      Account page's panel; a password-only session of a role that needs it,
      or any `403 mfa_step_up`, gets **Sign in again** (security.md §
      Two-step sign-in, § The prompt). `required` now reads false while
      `MFA_REQUIRED=false`.
- [ ] **The requirement is checked at the route, not in RLS.** Every owner
      route goes through `requireRole(…, 'owner')`, so a new one is covered
      without a decision, but a route that checks the owner role some other
      way would not be. Durable fix: step-4 WP-4.2's `app.auth_mfa`
      transaction setting, with the owner-level policies refusing without it.
      Trigger: organisations (WP-4.1), when the session context is rebuilt.
- [x] **Signing a run or a pack doesn’t require it** (below,
      "Two-step sign-in on sign-off"). **Done** (operator decision,
      2026-10-01): every signer needs it.
- [x] **The two-step sign-in banner can be dismissed** (from #282). Like the
      confirm-email banner, it hides until the next refused action or
      sign-in. **Decided (operator, 2026-10-01): keep it dismissable**,
      since every refused action brings it back (security.md § Two-step
      sign-in, The prompt). No change.
- [ ] **A native speaker's review of the Afrikaans** for "tweestap-intekening",
      "verifikasie-app" and "herstelkode" (§ Afrikaans).
- [x] **A lost phone and lost recovery codes needed the operator** (done
      2026-10-08, operator decision; 205_mfa_recovery). The person can ask
      at the sign-in's code step (an emailed link, then a 3-day wait with a
      cancel link in every email), a team admin can remove a member's
      factors at once (a member below admin only: a locked-out admin uses
      the self-service reset or the runbook), and the operator's runbook stays the last resort
      (security.md § Two-step sign-in → Recovery; deployment.md § Runbooks 14).
- [x] **Afrikaans for the recovery wording** (205, done 2026-10-08): the new
      sign-in, Account, `/mfa-reset` pages' and email lines were translated by
      the i18n-translator agent, checked by the i18n-checker and applied with
      `pnpm gen:i18n:apply af`. A native speaker's review stays open with the
      rest (§ Afrikaans).

## Hydrologist

Every engine decision marked "pending the hydrologist" in model.md is
collected as a checklist in issue #46; tick it there as they answer.

**Provisional decisions 2026-10-01.** Issue #90's calibration, data-quality,
EWR, planning and help-text questions (modelled area to D10) were answered
from the literature, provisionally, so the app can be called
production-ready: one row per question, with its source, in
[calibration-research.md § Provisional decisions](./calibration-research.md#provisional-decisions-on-the-hydrologists-questions-2026-10-01). They are **not** the hydrologist's sign-off; each item below
stays open until they confirm it. Two change the engine (1.62.0):
validation benchmarks from the calibration period (CR-5, engine-audit C4)
and zero-flow stretches scored (QF-3, C3). Rows marked "needs client data"
(the modelled area, QF-4's ratings, which Reserve table, which zero-rain
runs and accumulations are real) can't be decided without the client.

- [ ] **CHIRPS as a unit's driver, bias-corrected (engine 1.114.0, model.md
      §2.4h *CHIRPS as a unit's driver*).** Built from the operator's ask
      (2026-11-03). Two calls were made without the hydrologist: with no
      reference gauge, a unit with a MAP is corrected by the catchment's
      §2.4b monthly factors (catchment gauge ÷ catchment CHIRPS) and then
      levelled by k_unit, as the reference's factors are; and a station
      pairing (`correctAgainst`, §2.4i) is not a source of the correction
      here, so a project whose only point records are rainfall stations, with
      no reference gauge and its catchment on a station (§2.4b off), runs a
      bias-corrected unit raw. Ask: is §2.4b's catchment-wide bias a fair
      correction for a unit's own cells, and should the choice name a
      station to correct against (its pairing, at the unit's MAP)? Trigger:
      the next hydrologist round, or a client project with stations and no
      reference gauge.
- [ ] **A canal sized by a diversion curve (engine 1.113.0, model.md
      §2.6a *Sized by a diversion curve*).** The hydrologist's rule for one
      of the client's canals (2026-11-02) is built as a river off-take with
      `sizing: 'diversionCurve'` (y = a · x^b percent of the river, capped
      at a largest share and the canal's capacity). His answers
      (2026-11-02, second reply):
      1. *The unit of x*: **m³/s** (`diversionFlowUnit: 'm3/s'`).
      2. *Which flow x is*: the daily average present-day flow, after
         abstractions upstream: **`diversionFlowBasis: 'modelled'`** (the
         default). The canal's own unit has no irrigation.
      3. *Where the water goes*: the canal splits 50/50, half to the
         farmers and half to a dam in the town's unit; above the canal's
         take the river spills on. Engine 1.114.0 (migration 311, model.md
         §2.6 *Split between destinations*) models it as **one rule split
         between two destinations, 50 % each** (its one curve, its 0.236
         m³/s canal): the run reads it as the two half rules this entry
         first suggested (a/2, m/2, half the canal), so it takes exactly
         MIN(0.236 m³/s, MIN(97 %, a · x^b) × U₀) and splits what arrives.
         A curve can also differ by month, or be a plain maximum in some
         months (§2.6a *A maximum or a formula by month*), if the
         hydrologist's rule is seasonal. Still to ask: which unit the
         farmers' half goes to, and the canal's losses. For a split sized
         to what the destinations need, ask how a share a destination
         can't use should be read (engine-audit.md SP1: the operator's
         fixed split now, or each share sized to its own destination).
      4. *The EWR*: **none** (`handsOffEwr` off): the curve already keeps a
         low-flow release. Its priority against other users at the source
         is still open.
      5. *A hands-off flow*: none, for the same reason; all year.
      **Please confirm the unit.** In m³/s the cap binds long before the
      curve does: a · x^b ≥ 97 % up to x ≈ 29 m³/s, while the canal fills
      at 0.243 m³/s. So the rule is in effect "97 % of the river up to
      0.236 m³/s" and the curve itself never acts. In L/s the curve shapes
      every day instead (97 % up to 29 L/s, 17 % at 200 L/s) and the canal
      never fills. Configure it once he confirms m³/s against that.
- [ ] **The gap-filling product (engine 1.101.0, issue #604 R4-B,
      model.md §2.4b *Gap-filling product*).** Built off by default
      (`settings.gapRain` absent runs as before, to the bit). Calls made
      in the build, to confirm: each product and IMERG version on its own
      §2.4b fit over the whole record, always monthly; ERA5-Land always
      thresholded at 1 mm and quantile-mapped, IMERG by its factor alone;
      IMERG only past the last reading of the chosen products; the choice
      not read under a catchment station or for a unit's own CHIRPS
      (engine-audit.md GR1–GR6). Its control is Settings → Rain gaps →
      Gap-filling product (R4-E, ui.md § Model settings), and Data draws
      the products beside CHIRPS (ui.md § Data).
- [ ] **Daily reference ET (engine 1.104.0, issue #604 R5-E, model.md
      §2.4a *Daily reference ET*).** Built opt-in (a project without an
      `evap_et0_mm` series runs as before, to the bit). Calls made in the
      build, to confirm: read only under a monthly PE row and as it
      stands; NASA POWER's computed ET₀ on the newest days, replaced by
      AgERA5's once its month lands, with no correction between them; sea
      cells left out of the feed's mean (engine-audit.md ET1–ET3).
- [ ] **Past seasons like this one (issue #620, model.md §2.15c).** Built
      opt-in (an outlook's method `climateState`; the default `esp` is
      unchanged, and the ESP part of a `climateState` outlook is the same
      to the bit). Calls made in the build, to confirm: the ONI as one
      3-month value and the AAO as a 3-month mean, both wholly before the
      decision date; the two indices weighted equally, each standardised
      by its spread over the candidate years; k a third of the candidates,
      at least 10, and none drawn under 20 candidates; the SPI-3 at the
      decision date not a term. The issue asks for the hydrologist's
      sign-off on the analogue count; no skill score until the C3S slice.
- [ ] **The forecast-conditioned outlook (issue #620 step 6, engine
      1.106.0, model.md §2.15d).** The engine part is built and off until the
      copy holds a hindcast (`runForecastOutlook` returns `off` and runs
      nothing; the ESP is unchanged to the bit). Calls made in the build, to
      confirm with the skill gate (engine-audit.md FC1): Hazen positions,
      held observed ends and multiplicative tails; 20 hindcast years per lead
      month; the nearest analogue by standardised RMS distance; the 1 mm
      zero-month rule; systems weighted equally; the skill scored from this
      season's state, the forecast leading only above a CRPSS of 0. **Step 7
      is built** (`backend/src/outlooks/c3s.ts`, method `c3s`, migration 275,
      the panel's *Chance of each restriction level*, the farm card's line;
      model.md §2.15d § The backend bridge). Calls made in step 7, to
      confirm: the chances at the full demand (no level's ops), on the rule's
      review dates else the outlook's own; the newest init with any system
      issued by the decision date, not the init with the most systems (a
      decision on the 7th takes ECMWF's alone); "issued by" as the release
      day on or before the decision date (the release is at 12 UTC that day);
      the catchment boundary, else the units' polygons together, weighted by
      share × cos(latitude); under per-unit rain each unit's forecast
      reported but not driving the engine (it rescales units by the
      catchment's factor); the farm card saying only which side led. Still
      open: the methodology statement's paragraph on the forecast-conditioned
      outlook once the chances reach a report (a new methodology version if
      methodology-13 is published by then).
- [x] **C3S outlook read cost (issue #620 step 7, `outlooks/c3s.ts`).** A
      `c3s` outlook reads one chunk (one member's whole 215-day forecast over
      the 29 × 32 grid, ~0.4 MB gzipped) per member per hindcast year of each
      system used: about 600 GETs per system with 25 hindcast members, 5 000
      or more with every system, inside the job's transaction. Fine on the
      synthetic copy; on the full copy it is tens of seconds of S3 reads per
      outlook. The durable fix: the ingest also writes each system's monthly
      totals per cell (`c3s-hc-monthly/<system>/<MM>`, (year, member,
      lead_month, lat, lon), ~30× smaller and one chunk per system), which
      the bridge reads instead. Trigger: the first live outlook with the
      hindcasts backfilled, or a worker timeout on a `c3s` outlook. **Done
      ([#837](https://github.com/jaredhoward-dev/project-water-management/issues/837)):**
      the ingest writes `c3s-hc-monthly/<system>/<MM>` beside each hindcast
      (and derives it, one a run, for a hindcast held before), and the bridge
      reads it in one GET when it matches the daily hindcast's years and
      members, else the daily chunks; `c3s.test.ts` shows both paths give
      the same inputs on the synthetic copy (architecture.md § Data feeds).
- [x] **Runoff from each unit's own rain (engine 1.78.0,
      [#482](https://github.com/jaredhoward-dev/project-water-management/issues/482),
      model.md §2.4h).** Built off by default (`settings.unitRain` absent
      runs as before, to the bit). Every provisional call was answered by
      the operator on 2026-10-09
      ([#500](https://github.com/jaredhoward-dev/project-water-management/issues/500),
      items 1a–8) and is built in engine 1.85.0 (engine-audit.md § Decided
      rules 2026-10-09): the reference gauge's monthly factors × k_unit
      (each unit rescaled to its own MAP), fitted against the checked gauge
      rain; the 0.25–4 clamp kept with a warning outside 0.5–2; `rnl` for
      units; 10 complete years; a CHIRPS-GEFS forecast corrected like the
      unit's CHIRPS; a unit's own gauge through §2.4c/§2.4d; CHIRPS that
      averages 0 mm a year skipped as unusable; no land units runs the
      catchment rain; MAP-from-grid coverage shown below 100 %. Engines
      1.80.0–1.84.0 had built item 1 from the issue's original wording.
      Still open, tracked below: the fit at the gauge's own cell (1b), and
      the MAP's own period. Also left: the run window still follows the
      catchment rain series. (The land cover's low-flow threshold, once on
      the flow shares, is on each unit's natural MAR share from engine
      1.105.0, issue #616, as the EWR split is, FM1.)
- [ ] **Fit the reference gauge's factors at the gauge's own CHIRPS cell
      (issue #500 item 1b).** The decision is the cell the reference gauge
      sits in, with the reference unit's centre only when the gauge has no
      location. Rain gauges have no location on the map (a rain series is
      not a map point), so every run uses the reference unit's centre cell
      and says so (`cellReason: 'referenceUnitCentre'`, model.md §2.4h).
      Durable fix: give a rain gauge a map point (a gauge point on the Map
      tab, or a location on the series), have `runs/referenceCell.ts` read
      the cell holding it (fetching it for the cell cache if no feed has),
      and set `cellReason: 'gaugeCell'`; an engine version bump, since the
      factors move. Trigger: a client project turning a reference gauge on
      whose gauge sits in another cell than its unit's centre, or the rain
      gauge map point being built for another reason.
- [ ] **Leave §2.4e rain-source days out of the reference fit? (issue
      #500, engine-review finding 4).** The reference gauge's factors are
      fitted on the checked catchment rain over its whole record
      (`prepare.ts` `checkedCatchmentRainRecord`), which includes the days a
      rain-source period (§2.4e) sets from an alternate series × its factor
      or from the reanalysis fallback. On those days the fit compares that
      series, not the gauge, with the CHIRPS cell, so it may pull a month's
      factor towards whatever the alternate series' own bias is. Two-line
      fix if the answer is "leave them out": in `checkedCatchmentRainRecord`
      with `fitExcludeAccumulations`, blank every day whose
      `r.rainSource.code[t]` (applyRainSource's per-day code) is not -1, as
      `blankFitExcluded` blanks the accumulation windows; bump the engine
      version, since factors move on projects with periods. Keeping them is
      defensible too: the factors are meant for the rain the model runs on.
      Trigger: the hydrologist's answer (model.md §2.4h *Still
      provisional*).
- [ ] **The unit MAPs' own period against the 1991–2020 MAP period (issue
      #500).** k_unit compares a unit's MAP with its CHIRPS over the MAP
      period, so any difference between the MAP source's years and
      1991–2020 goes into the unit's rain level. The client's units take
      their MAPs from the Western Cape (Berg WAAS) MAP surface, which names
      no common period: station MAPs over each station's patched record,
      the study's hydrology over the hydrological years 1927–2004 (DWAF
      2007 Report No. 2; 2010 summary report §2.2–§2.3; model.md §2.4h *The
      MAP's own period*). Durable fix: read Report No. 2 for the station
      periods (DWS's site refuses downloads; ask the client's hydrologist
      or DWS for a copy), then record the expected difference in the unit
      MAPs' source, or widen `mapPeriod` to every year CHIRPS has (from
      1981) where that narrows it. Trigger:
      the client's first per-unit run, or the hydrologist's review of the
      unit MAPs.
- [ ] **Accumulations in a station pairing's complete years (engine
      1.96.0, engine-audit.md RS6, model.md §2.4i *Accumulations and
      complete years*).** **Provisional decision 2026-10-24 (to be
      confirmed by the client's hydrologist):** a §2.4d multi-day
      accumulation's days count as read when the pairing counts its
      complete years (the total is known and the forcing spreads it), and
      the factors still leave the window out. Up to 1.95.0 a station with an
      accumulation in every year was refused outright. Sources: WMO-TD/No.
      341 (1989) accepts accumulated amounts within a month in lieu of daily
      totals; Lynch (2004, WRC Report 1156/1/04) marks a month with a
      reliable accumulated total usable. To confirm: is that right for the
      client's stations, and should a window longer than WMO's 3 days break
      its year? Durable fix: the hydrologist's answer, then a length limit in
      `completeYears` if they want one. Trigger: the client's first station
      pairing, or a station refused for too few complete years.
      **Also open (found in review):** for the station that is the
      catchment gauge, a §2.4e rain-source period's replacement days are
      another series' rain, yet they count in its pairing's complete years
      and factors, against the CHIRPS at the station. Whether they belong in
      a pairing is the same question U1 asks of the reference fit (model.md
      §2.4h *Still provisional*); ask it of both. Durable fix: leave
      rain-source days out of the fit's record (and the count) if the
      hydrologist says so. Trigger: the same answer as U1's.
- [ ] **The EWR split's MAR period (engine 1.94.0, issue #553,
      engine-audit.md ES1, model.md §2.5b).** From engine 1.105.0 (issue
      #615, FM1) every run splits the EWR by each unit's natural MAR ÷ the
      units' total, under both methods; the period the MAR is taken over is
      provisional: the run's complete water years, or every historical day
      when there are none. To confirm: is the run's own water years the
      right period, or a fixed reference period (as the unit MAP period,
      1991–2020); should a run without a complete water year refuse the
      split rather than take every day; and (issue #619) are shares from
      each unit's own natural runoff, which give the cumulative natural MAR
      at every site, what the client's "cumulative flow" meant? Durable fix:
      the hydrologist's answer, then change `ewrSplitDays` if it differs.
      Trigger: the client's first run on engine 1.105.0.
- [x] **No release between #615 and #616 (issue #619 sequencing,
      engine-audit.md FM1).** Engine 1.105.0 split the EWR by natural MAR
      shares while Fragmentation's flow was still split by the flow share,
      so an inner EWR site or hands-off EWR flow under Fragmentation read
      a requirement out of proportion to the flow it was given. **Done:**
      #616 ships in the same engine 1.105.0, so the flow, the EWR, the
      land-cover threshold and the priority users' claims all follow one
      natural MAR share per unit, and no release carries #615 alone.
- [x] **The fit record doesn't fingerprint Fragmentation's EWR share
      forcing (issue #615 acceptance, engine-audit.md FM1).** Under
      Fragmentation each calibration candidate's EWR shares come from GR4J
      runs on the Per unit forcing (built in engine 1.105.0, scored days
      `runModel`'s to the bit), but `fitRecord.forcing` still records only
      the catchment forcing, so a unit's station, MAP or CHIRPS level
      moving after a Fragmentation fit doesn't read "Forcing changed since
      fit". Durable fix: under Fragmentation record the share forcing's
      `UnitRainFingerprint` in the fit record (a field of its own, so
      `fitFlowMethod` keeps reading `fragmentation`), give the run summary
      the same fingerprint, and compare both in `fitRecordStatus` as Per
      unit's are. Trigger: before the client calibrates a Fragmentation
      project on engine 1.105.0, or with #616, whichever is first.
      **Done with #616 (engine 1.105.0):** the fit record carries
      `forcing.shareRain` under Fragmentation (the Per unit forcing
      fingerprint the share runs ran on; null with no land unit, absent
      under Per unit), the run summary the same (`summary.shareRain`), and
      `fitRecordStatus` sets `shareRainChanged` (and with it
      `forcingChanged`) when it moves. **Superseded in engine 1.109.0 (issue #658,
      engine-audit.md FM2):** Fragmentation is retired, so a Fragmentation
      fit reads "Parameters not fitted for this method" and
      `shareRainChanged` is gone; `forcing.shareRain` stays readable on
      older fit records.
- [ ] **The client regression suite's deviation list after FM1 (issue
      #615, engine-audit.md FM1).** The suite feeds the workbook's own
      natural flow, without the units' runoff, so its shares fall back to
      the area shares (why `noUnitRunoff`), which is b023's area method,
      and its flow and EWR columns match b023 (checked green against the
      current extract with #616); once the client data is re-extracted
      (issue #523), rerun it and confirm nothing else moved, and add a
      run-from-rain check of the EWR columns under FM1 if it is to be
      pinned. Trigger: the fresh re-extract.
- [x] **Drop the retired flow-share node columns (issue #616, contract
      half of [266](./data-model.md#flow-share-methods-retired-266_retire_flow_share_methodsql)).**
      Migration 266 stripped `flowShareMethod` and `hiLoSplit` from the
      settings but kept `node.area_hi_km2`, `node.area_lo_km2` and
      `node.flow_share_manual`, which the backend from engine 1.105.0
      neither reads nor writes, so a backend still on the previous release
      keeps working while the new one rolls out. Durable fix: a forward
      migration that drops the three columns (no policy, function or view
      reads them; check `catalogue.db.test.ts` and any `SELECT *` first),
      with the `/safe-migration` checks. Trigger: once the `backend@`
      release carrying migration 266 is in production and no older backend
      can be rolled back to. **Done (issue #836):**
      `366_drop_flow_share_columns.sql` drops them; nothing read them
      (no policy, view, index or function, no `SELECT *` on `node` in
      app code), and `store.db.test.ts` checks they are gone.
- [x] **The daily EWR at the outlet from the DRM tables (engine 1.77.0,
      [#455](https://github.com/jaredhoward-dev/project-water-management/issues/455),
      model.md §2.9f, engine-audit A8).** Built off by default (the pragmatic
      EWR). **Confirmed by the client's hydrologist 2026-10-10 (#90 A8, via
      B1a and B2):** the daily lookup is their own process; both scalings
      stay, the area ratio the default. It asked: which scale factor (natural MAR or area
      ratio) a project should use; the model's MAR from the natural flow at
      the outlet over the historical days, before land cover and net of
      natural bed losses; a rising natural percentile row read as its
      running minimum; below the driest point the Reserve flow scaled with
      q ÷ N₁₀ (as A1). Trigger: the hydrologist's answer, or the client's
      first run judged by the DRM tables.
- [ ] **Network, supply, crops and dams: provisional decisions 2026-10-01**
      (issue #90, the hydrologist list from *Supply order at a dam* to
      *WP-1.35 Land-cover split*). Each item was researched against published
      South African practice and decided **provisionally, to be confirmed by
      the client's hydrologist**; the record, one row per item with its
      source, is [engine-audit.md § Provisional decisions
      2026-10-01](./engine-audit.md#provisional-decisions-2026-10-01-network-supply-crops-and-dams),
      and model.md marks each section. Built where the evidence clearly
      pointed elsewhere (engine 1.63.0): an unknown dam area is 7.2 · C^0.77
      m² (Maaren & Moolman 1985, via Sawunyama 2013) instead of capacity ÷
      3 m, whose source was never found; a save takes a dam area exponent
      0 < b ≤ 1; the sediment warning asks for a dam's in-service date; and
      both importers flagged a near-empty placeholder pool (Q18; since
      2026-10-12 only a neutral note of a small pool's capacity, issue #523
      C3). Everything
      else was kept. **Still the client's data**, each surfaced in the app:
      which dams keep a reserve (form hint), Q19
      upstream-to-dam % per farm (run warning on a dam-less farm), which
      units are run of river and their pump capacities (import flag, run
      warning, evidence-pack gate), each priority user's population (for the
      NWA basic-needs exemption), each property's GN 538 rate (run warning),
      municipal return shares (treatment works records), soils and root
      depths (the 25 mm store), the A-pan row's pan type (before a WR90
      preset or the SABI crop set is applied), sediment rates and surveys,
      borehole d and k and whether they pumped during the calibration
      record, and land-cover classes and areas. Trigger: the hydrologist's
      answers on #90; a reversal becomes a new engine version with its
      engine-audit.md entry.

- [ ] **Crop supply table (engine 1.73.0, issue #408):** confirm the
      decisions of [model.md §2.7k](./model.md) (open question R3 in
      engine-audit.md): fixed shares with no cascade between sources, the
      other unit's dam giving after its own unit and before its spill, only a
      dam upstream or on another branch (no dam downstream pumping up), and
      no pipe losses. Trigger: the hydrologist's answer on #90; a change is a
      new engine version.

- [x] **River abstractions beside a dam (engine 1.65.0, issue #344):**
      **confirmed as built by the client's hydrologist 2026-10-11 (#90 R2);
      engine-audit R2 and model.md §2.7j say so.**
      confirm the decisions of [model.md §2.7j](./model.md) (open question R2
      in engine-audit.md): the abstractions take after the dam side from the
      flow passing the dam (its spill too), keep the unit's hands-off flow,
      share the river by the demand objects' supply order, and a pool (issue
      #90 Q18) starts full and refills only from the flow above what must
      pass. Trigger: the hydrologist's answer on #90; a change is a new
      engine version. The pools are settled (2026-10-11, #90
      River-abstraction pools; engine 1.86.0, issue #523 B2): storage only,
      no rain, no evaporation, no area.

- [x] **Calibration record:** the gauge vs the logger over their overlap,
      [#1](https://github.com/jaredhoward-dev/project-water-management/issues/1)
      (closed 2026-09-25). Decided: the logger is the calibration and
      validation target, and the gauge column (not a suitable calibration
      record; private source repo) is a regional wet/dry index only
      ([model.md §2.10](./model.md), [plan.md § Questions](./plan.md#model-and-hydrology-for-the-hydrologist)).
      The hydrologist's agreement was assumed by the operator, not given in
      writing; reopen #1 if they disagree. Plan items 1–3 (no silent default
      pick, a neutral agreement warning, the findings in model.md) landed
      earlier. Still open, and separate: the rating, area and fit-limitation
      questions (plan.md questions 2–4), and the runoff-ratio check, which
      needs the client workbook back in
      `../project-water-management-source/Original/`.
- [ ] **Validation signature thresholds and parameters to confirm**
      (engine 1.55.0, CR-16, [model.md §2.10d](./model.md), *Validation
      signatures*). Built on these engineering defaults; put each as
      "confirm or change": the Hughes et al. (2003) filter at α 0.995,
      β 0.5 and one forward pass (or three, as §2.9d's Lyne–Hollick); the
      Eckhardt (2005) filter's a 0.98 (or a from the record's recessions,
      Eckhardt 2008) and BFImax 0.25 (hard-rock perennial; 0.50 or 0.80
      elsewhere); the provisional warning limits: the simulated BFI more
      than 0.15 from the observed by either filter, the low-flow FDC's slope
      bias or %BiasFLV beyond ±50 % (the slope bias only where both curves
      flow above 0.001 m³/s at Q95), and a held-out recession skill below 0
      with 8 or more segments ("not judged" with fewer); the Q70–Q95 slope
      segment; holding out every third segment; and keeping the quality-flagged days in the BFI and FDC (the
      recession segments leave them out). The thresholds are the engine's
      constants (`BFI_WARN_DIFF`, `FDC_LOW_WARN_PCT`, `HOLDOUT_SKILL_WARN`,
      `RECESSION_MIN_SEGMENTS` in `plausibility/signatures.ts` and
      `recession/check.ts`); the Runs panel reads them through
      `PROVISIONAL_SIGNATURE_LIMITS`, so the answer changes one place, and
      a change to a warning bumps `ENGINE_VERSION`.
- [ ] **Demand sources to confirm** (engine 1.56.0, issue #54 Q11,
      [model.md §2.7f](./model.md) "The source"). Built on these readings of
      the client's rule; put each as "confirm or change": a per-head norm
      for livestock counts as `perCapita` (the rule names people only); a
      meter record and an AADD are always given as m³/day by month (never a
      count × a metered litres per head); a new object stays "not recorded"
      even when it starts at a category's norm (Red Book 230 l, 45 l per head
      of cattle), until the modeller picks its source; and the workbook
      importers record a typed-over demand as `other`, not as an AADD even
      where the workbook's number came from one.
- [ ] **Flow gap filling defaults to confirm** (engine 1.23.0, issue #66,
      [model.md §2.10i](./model.md)). Built off by default on these
      engineering defaults; put each to the hydrologist as "confirm or
      change": the 5-day interpolation limit (seasonal?); one whole-record
      donor ratio (or per month / per flow class); the donor refusal
      thresholds (r < 0.5, fewer than 365 shared days); clamping a donor day
      to the record's own maximum (or the weir's rated maximum); and never
      scoring filled days by default (`qualityFlags.infilled` 'exclude').
      The hand-off to CR-18/19 is done: the flags read the fill's code as
      *infilled*, and the quality flags' infilled treatment replaced the
      branch's own `useFilledDays` switch (never deployed).
      **Provisional decision 2026-10-01 (to be confirmed by the client's hydrologist):** keep every default as built ([calibration-research.md § Provisional decisions](./calibration-research.md#provisional-decisions-on-the-hydrologists-questions-2026-10-01)).
- [ ] **A full allocation and the basic-needs floor** ([engine-audit W1](./engine-audit.md),
      engine 1.44.0, issue #123; to put to the hydrologist through #90).
      A restriction what-if holds a domestic or municipal object's floor
      (25 l a person a day), on a full-allocation run too, but a full
      allocation alone rescales the object, floor included, to the unit's
      registered volume (0 in a year with nothing registered), and the
      results then never show it below basic needs. Domestic use and basic
      human needs aren't licensed uses. Decide: (a) hold the floor after the
      allocation factor on every day, or (b) keep the rescale and report the
      floor from the demand before it, so those days show as below basic
      needs. Either is a change to `allocations/mode.ts` `planAllocations`
      or the floor reporting, an `ENGINE_VERSION` bump, and W1 closed.
- [ ] **Drought restrictions (WP-3.8) to confirm** (engine 1.54.0,
      [model.md §2.7i](./model.md); to put to the hydrologist through #90 /
      #46). Built off by default on these choices; confirm or change each:
      one rule per project on the **total farm dam storage** by default (every
      farm dam, Σ storage ÷ Σ capacity, the review triggers' basis; some dams
      or each unit's own dam are options); the level **decided on review dates and held** until
      the next review or lift date (no daily re-evaluation or hysteresis);
      the storage read at the **start of the review day**; a fresh run's
      **first day decided** from its starting storage when the latest date
      before it is a review; **every unit's demand** cut, the other water
      users not; the demand kept as the demand, so a cut **counts as a
      shortfall** in the assurance of supply; the **outlook, its triggers
      and firm yield run without the rule**; the Settings template's
      levels (60 / 40 / 25 % of capacity; irrigation 20 / 40 / 60 %,
      domestic and municipal 10 / 20 / 30 %) as a starting point only.
      From engine 1.54.0 also: under the **own-dam basis** a unit without a
      dam isn't restricted by storage (only by the EWR trigger); the **EWR
      trigger** reads the site's pragmatic EWR shortfall on the **day
      before** a review only (not a count of recent days, not the Reserve
      rule tables' monthly compliance) and raises the level to at least its
      own; a rule **from the published notice** is one level in force below
      100 % from the publication date to the next expected one.
      From engine 1.70.0 (issue #90 Q30, the operator's decision): a dam that
      comes into service mid-run **can only make a review milder while it
      fills**: each review reads the level with the filling dams left out and
      counted and applies the milder, until the dam first starts a day at the
      mildest level's share of its capacity (no published source covers first
      filling; judgement).
- [x] **Drought restrictions on the other water users: decide whether and
      how** (engine 1.54.0, [model.md §2.7i](./model.md)). **Answered
      2026-10-11 (issue #90, other water users): option (d), per user.**
      Built in engine 1.86.0 (issue #523 B3, [model.md §2.7c](./model.md)):
      each Priority user has an optional fixed restriction % (default none),
      applied to its demand in a curtailment and by the drought restriction
      rule, marked "fixed %, no basic-needs floor"; the rest of its EWR
      charge stands and is never moved onto the farms. Option (b) stays the
      durable fix, tracked below. The question as it was put: the rule cuts
      only hydrological units: an other water user's demand has no category
      and no population, so a cut on it could take a town below basic needs
      with nothing to stop it. Options, for the hydrologist and the client:
      (a) leave users uncut (today; a municipal abstractor's own restriction
      stages are outside the model); (b) give user nodes a restriction
      category (domestic / municipal / industrial / other) and a population,
      then cut them by their category's share with the 25 l floor, as a
      demand object is; (c) model towns and industry as demand objects on a
      unit instead of user nodes, so the rule, the categories and the floor
      already apply; (d) one % cut for every user with no floor, marked as
      unprotected. Trigger: a catchment where a municipal abstractor sits on
      the river as an other water user and is restricted in practice.
- [ ] **A basic-needs floor for Priority users** (option (b) above; the
      durable fix behind engine 1.86.0's fixed restriction %, [model.md
      §2.7c](./model.md)). A Priority user's fixed % has no floor, since a
      user has no population: a large % can take a town below 25 l a person
      a day. The fix: a population (and a restriction category) on user
      nodes, cut through the demand objects' floor (§2.7f) in a curtailment
      and under the drought restriction rule, as the NWA reading in §2.7c
      asks. Trigger: the client gives the population each Priority user
      serves.
- [x] **A level that cuts nothing still applies a Priority user's fixed %**
      (engine 1.86.0, issue #523 B3, [engine-audit.md P2](./engine-audit.md),
      [model.md §2.7c, §2.7i](./model.md)). Under the drought restriction rule
      a Priority user with a fixed % asked for D × (1 − c) on every day its
      level was above 0, so a "watch" level whose cuts are all 0 % restricted
      every such user by its full %. **Decided by the operator 2026-10-12 and
      built (issue #523):** the % applies only at a level that cuts some part
      of a unit's demand (any cut above 0), so a watch level restricts nobody:
      `network/simulate.ts` (`usersCut`, from `PlanRestriction.cutsDemand`)
      and the drought restriction self-check; the Python cross-check doesn't
      model the rule, so it is unchanged. Released with #523's engine bump.
- [x] **Count a transfer out of the catchment as its source unit's use in
      the allocations comparison and under the cap** (engine 1.86.0, issue
      #523 B5, [engine-audit.md X1](./engine-audit.md), [model.md §2.6 and
      §2.12a](./model.md); provisional, needs the hydrologist). Today §2.12's
      modelled use M and the cap's surface use (G − GW) leave a dam rule's
      water pumped out of the catchment out, so a capped scenario doesn't
      limit it and the Allocations tab doesn't show it, while the licence
      impact board (§2.14a) counts it as use. The durable fix (recommended):
      count it as the source's surface use, in M (as a dam draw, for a dam on
      the river; for a dam beside the river it was already counted at the
      intake when diverted, so not again) and in the cap (the rule's volume
      within the source's surface room, shared pro rata between its external
      rules of one priority), with the self-checks and the Python cross-check.
      Not built in #523: it changes the transfer rounds in `simulate.ts`, the
      intake measure in `allocations/compare.ts` and their checks, and
      whether water pumped out rides on the unit's licence or on a transfer
      authorisation of its own is the hydrologist's call. Trigger: the
      hydrologist's answer, or a catchment with a transfer out and a licence.
      — *Done 2026-10-12 (engine 1.88.0, issue #523): decided by the
      operator and built as recommended. M counts it as a dam draw (not again
      on a dam beside the river, measured at its intake); under a cap each
      source's rules out share its surface room pro rata in the transfer
      rounds; the self-checks, the backend's reading and the Python
      cross-check (probe `transfer-out-of-catchment-cap`) follow. It rides
      on the unit's licence, which never under-counts use
      ([engine-audit.md X1](./engine-audit.md)).*
- [ ] **A pump capacity on other water users (WP-3.8) to confirm** (engine
      1.58.0, [model.md §2.7c](./model.md); to put to the hydrologist through
      #90 / #46). Built off by default (null = no limit) on these choices;
      confirm or change each: the capacity caps only the **river take**, not
      the user's boreholes; a **priority user's claim** on the farms upstream
      is MIN(demand, capacity), so they pass no more than its pump can lift
      (the alternative, passing the whole demand, leaves water flowing past
      a pump that can't take it); **no capacity is silent** (a farm's
      river-pumping rule without one warns; a user never had one), though
      an evidence pack isn't issued on a user with demand and no capacity
      (`evidence-10`); and the
      reported **pump-limited** demand counts only what the river had within
      the user's priority and allocation room, so a day the farms upstream
      passed only the capped claim shows 0. Trigger: the client's pump
      capacities for its municipal and industrial abstractors (issue #54 Q1),
      or the hydrologist's answer.
- [ ] **Which dam evaporation preset for the client's catchment** (engine
      1.49.0, [model.md §2.7a](./model.md) item 4). Built without changing
      the default (one flat 0.75 × A-pan): Settings → Demand → **Dam
      evaporation preset** fills the monthly factors from flat 0.75, or from
      the WR90 monthly lake factors (0.81–0.88 × S-pan, Midgley et al. 1994)
      converted to A-pan at the project's own monthly A-pan with WR90's
      monthly S-pan ← A-pan equation or Taljaard's (2023). With a Western
      Cape-like A-pan these give about 0.52–0.73 × A-pan through the year,
      0.66–0.68 over it, below the flat 0.75. Put to the hydrologist: keep
      flat 0.75, or which WR90 conversion (WR90's 1994 regression or
      Taljaard's refit on ten stations); whether the 55.4 / 38.5 mm A-pan
      floor below which a WR90 fill is refused is right; whether WR90's large-reservoir lag
      suits small farm dams; and whether a site study or the quaternary's
      WR2012 evaporation zone should replace the national monthly factors.
      Once chosen, fill it on the client project (it is a project setting,
      not a default). **Provisional decision 2026-10-01** (issue #90, to be
      confirmed by the client's hydrologist): keep flat 0.75 as the default
      and fill no preset yet; WR90 lake factors with Taljaard's conversion
      once the client's A-pan row is confirmed to be A-pan, not S-pan.
- [ ] **Human impacts (WP-1.33–1.35) to confirm** ([model.md §2.7c](./model.md)).
      Built 2026-09-25, off by default, on the engineering decisions below,
      not client sign-off. Put each to the hydrologist as "confirm or change":
      - WP-1.33 other water users (engine 0.22.0): are there towns, industry
        or unlisted irrigators upstream of the logger, and what do they take
        (monthly m³/day) and return? Priority: a priority user's demand is
        passed down by the farms upstream (split by each unit's natural MAR
        share like the EWR, engine 1.105.0, issue #616; farms divert less, then pass inflow below the dam), and it is
        **not curtailed** for the EWR (its charge stands, not moved onto
        farms; from engine 1.86.0 only by its fixed restriction %, when it has
        one); a non-priority user takes what reaches it and is curtailed like a
        farm. Confirm both rules and which priority each user has. Known
        limit: a farm never releases stored water for a priority user, and
        development (users, their demand) can't vary within a run.
      - WP-1.34 boreholes (engine 0.23.0): do boreholes matter in the client
        catchment, and is there any data on pumping volumes, distances from
        the river or aquifer tests? Confirm the method (a lagged linear
        reservoir with capture share d and time constant k, not a Glover/Hunt
        kernel) and the values. If the calibration record was measured while they
        pumped, calibrate with them in the model (model.md §2.7d).
        **Changed in engine 1.10.0, pending the hydrologist's confirmation:**
        depletion the river can't give was dropped; it is now carried over as
        a deficit, taken off the first flow back and never written off
        (bounded by the depletion generated; the run warns with what is still
        owed at its end). Drafted from the hydrologist persona's review of
        this issue (item 15), not the real hydrologist: confirm it, or say
        whether to cap the carry-over (the review's option: d × the water
        year's pumping).
      - WP-3.9 individual boreholes (engine 0.36.0): confirm the supply order
        (primary direct, then dam-target, then the dam and river, then
        supplemental, then emergency), what a dam-target borehole does in each
        mode (primary keeps the dam topped up; supplemental adds today's
        shortfall and first lifts a dam below dead storage; emergency refills
        a low dam; primary and emergency only on a day the dam is drawn for
        demand, engine 1.8.0, since pumping into it with nothing to irrigate
        took the room winter inflow needed and spilled; model.md §2.7d), and
        whether a farm needs a fill-to level or pumping season per borehole
        instead, and that annual caps reset on 1 October. **Built as a draft
        (engine 1.12.0, issue #46 item 7):** each property's own GN 538 volume
        (area × the Table 2 rate the modeller enters, at most 40 000 m³/a),
        the most pumped in any 12 months, and warnings for an unknown volume
        and a depletion share ≥ 80 % (model.md §2.7d). Confirm with the
        hydrologist: the 80 % alluvial threshold, whether to ship the
        gazette's quaternary → rate schedule as data (not done: the scanned
        table's column layout can't be verified row by row), and one property
        per node. Trigger: the first licence application with boreholes. Also: one depletion lag
        per node is shared by its boreholes; per-borehole lags if a
        geohydrology report gives different response times.
      - **Provisional decision 2026-10-01** (issue #90, to be confirmed by
        the client's hydrologist) on WP-1.34 and WP-1.35: the lagged
        reservoir and the deficit carry-over, the GN 538 volume rule and the
        Q75 daily split are kept; the values, areas and classes are client
        data (engine-audit.md § Provisional decisions 2026-10-01).
      - WP-1.35 land cover (engine 0.24.0): which covers matter in the client
        catchment (invasives, plantations, riparian stands) and their
        condensed areas? The class reductions are indicative mature-stand
        values (model.md §2.5a); confirm them, or supply the Scott & Smith /
        Gush curves by age and site the CMA uses. Confirm the daily split
        (low-flow share on each day's flow up to the Q75 natural flow, the
        other share above it) and whether orchards and vineyards need a class.
- [ ] **A resized dam follows its own area–volume relation** (engine 1.10.0,
      [model.md §2.13](./model.md)). Built, pending the hydrologist's
      confirmation: drafted from the hydrologist persona's review of issue
      #46 (item 11). The storage–yield curve and a scenario's dam-capacity op
      take A_full × (C_new / C)^b (a survey curve cut or extrapolated) instead
      of scaling the area with capacity; doubling a 3 m-deep 100 000 m³ dam
      gives 54 150 m², not 66 667. Confirm, and say whether the larger side
      should wait for a surveyed curve ("A resized dam's shape" under Yield).
      Also for them: the default exponent is 0.7 (Liebe et al. 2005), while
      WR2012 (TT 690/16 §2.2) gives 0.6 as the South African average, and an
      unknown dam's area could follow A = 7.2 · C^0.77 m² (Sawunyama 2013)
      instead of capacity ÷ 3 m. Both change every such dam's evaporation,
      so both wait on the hydrologist (model.md §2.7a). **Provisional
      decision 2026-10-01** (issue #90, to be confirmed by the client's
      hydrologist): the resize rule and the 0.7 exponent kept; the unknown
      area changed to 7.2 · C^0.77 (Maaren & Moolman 1985) in engine 1.63.0,
      since the 3 m depth's source was never found.
- [ ] **Engine audit decisions to confirm** ([engine-audit.md](./engine-audit.md)).
      Implemented 2026-09-24 on simulated hydrologist and CMA-assessor
      recommendations (reports in gitignored `reviews/persona-*-audit-decisions.md`),
      **not** client sign-off. Put each to the hydrologist as "confirm or change":
      - H1: closed. Engine 1.0.0 removed the legacy model (2026-09-26,
        issue #16); GR4J is the only runoff model, and the operator waived
        the review that was to come first. Nothing left to confirm.
      - N3 (engine 0.14.0): a 25 mm soil-water store carries effective rain
        over; 0 reproduces the workbook. Confirm the size per soil/root depth.
      - Q5 (0.16.0): `damMinPct` is the dam's minimum operating level;
        existing values were reset to 0 (they were the workbook's transfer
        minimum).
      - N1 (0.16.0): irrigation efficiency e and losses returning β replace
        return flow %; backfilled so a crop is now fully supplied (r > 0 →
        e = 1 − r, β = 1). Ask whether the client's crop factors already
        include losses (then scale them by 1 − r to keep today's numbers).
      - N2 (0.16.0): dam evaporation (lake factor 0.75 × A-pan), rain on the
        dam and seepage; unknown areas use capacity ÷ 3 m (warning W6).
        Needs each dam's area when full, and confirming the "Mantel & Hughes
        2023" 3 m median depth reference (not verified). Rain on a dam is
        partly double-counted with land runoff. **Provisional decision
        2026-10-01** (issue #90): the reference was never found, so engine
        1.63.0 estimates an unknown area as 7.2 · C^0.77 m² (Maaren &
        Moolman 1985); N1, N3, N4/Q3/Q18 and Q5 are provisionally kept
        (engine-audit.md § Provisional decisions 2026-10-01).
      - N4/Q3/Q18 (0.16.0): transfers capped at the receiver's room; an
        explicit priority, with equal priorities sharing pro rata.
      - Q17/Q13/Q11 (0.17.0): EWR shortfall charged to upstream farms pro
        rata to net impact at the outlet and every gauge (the rest reported
        as natural), split into irrigation and storage parts; the old AB is
        kept as "reach shortfall"; zero-demand farms get no irrigation cut;
        "Demand left %" bounded, "—" under 1 m³/day; equitable share labelled
        a fairness benchmark, not an allocation.
- [x] **Attribution follow-ons (Q17): the site flag and the site list**
      (engine 1.5.0, migration 086, issue #64). A gauge has an "EWR site"
      flag (`ewrSite`, default true, so every existing project runs as
      before): unticked, it charges nobody and a Reserve rule table there is
      skipped; the outlet is always a site and only a gauge can be unticked
      (model rules, the API and scenarios). It is on the one-node form, a
      gauge's `node.set` field in a scenario (always a baseline
      assumption), and run comparison's *What changed* lists the EWR site
      list changing ([model.md §2.7b](./model.md), [run-comparison.md](./run-comparison.md)).
- [x] **The per-run attribution self-check is exact at every site**
      (Q17, engine ≥ 1.6.0). A run stores each transfer rule's daily volume
      (`transfer_rule@<rule id>` on its source farm, for every rule that can
      move water, `network/transferSeries.ts`), so the self-check recomputes
      `J_int` and every site exactly, a site a transfer crosses included
      (checked with a perturbed charge there, `transferSeries.test.ts`), and
      the farm projection's recompute is exact on a transfer loop without
      `bindingApproximate`. Runs from before 1.6.0 keep the fallback (exact
      only where no transfer crosses a site; the loop cut). About 1 % more
      series before compression on the examples with transfers
      ([model.md §2.7b](./model.md)).
- [ ] **Issue #46 persona drafts: built; the rest waits on the hydrologist** (2026-09-27).
      Two simulated reviewers (hydrologist, licence assessor) drafted "confirm or
      change" answers to every #46 item (issue comments; reasoning and the
      follow-up primary-source research in the gitignored
      `reviews/persona-*-issue46*.md`). Three were defects, fixed: dam-target
      boreholes pump only on a day the dam is drawn for demand (engine 1.8.0);
      a freshet is a flood hydrograph, not days held at the peak (1.9.0); and
      groundwater pumped into a dam is netted out of surface use in the
      allocation comparison (no bump). Built as drafts, none changing a
      default: an enlarged dam resized along its own area–volume relation and
      unmet borehole depletion carried as a deficit (1.10.0); the natural-MAR
      warning, assurance over complete water years, the lowest trigger band
      from the lowest storage on record, and the freshet peak labelled
      daily-mean with a warning when natural flow rarely reaches it (1.11.0);
      the GN 538 volume per property with a 12-month check, and flow
      flat-lines by the record's resolution (1.12.0, migration 089).
      Waiting on the real hydrologist, because they change defaults or rest on
      judgement no published standard settles: `ewrChargeSource` →
      `ruleTable` and `lowFlowMeasure` → `baseflow` (decided 2026-10-10: total
      flow); the base-flow filter's three passes (settled 2026-10-12: one
      pass, as Hughes et al. 2003, engine 1.87.0, issue #523 D3);
      τ 0.2; outcome cut-offs 0.95 / 0.85 and the 5 % / 20 % days; the 0.9
      annual assurance threshold; priority users exempt only for basic human
      needs, with an optional restriction % (provisionally 2026-10-01: the
      NWA basic-needs reading adopted as the target, applied once each senior
      user's population is known); the dam area exponent 0.6
      (WR2012) instead of 0.7 and the fallback area 7.2·C^0.77 (Sawunyama
      2013) instead of capacity ÷ 3 m (provisionally 2026-10-01: 0.7 kept,
      the fallback changed in engine 1.63.0); which dam evaporation preset (the
      WR90 monthly presets are built, engine 1.49.0, but 0.75 × A-pan, the
      top of SA practice, stays the default; see "Which dam evaporation
      preset" above); plantation classes by
      short/long-lag curve with rotation-average values; rain accumulations
      (tagged ones missing, auto-spread only up to 10 days); the ±15 %
      natural-MAR tolerance. Still to build, not a judgement: a scenario op
      for a dam's surveyed curve (§ Yield) and GN 538's quaternary → rate
      schedule as data (Appendix B is a scan; the rate is an input today).
      **Provisional decision 2026-10-01 (to be confirmed by the client's hydrologist):** for the items in this pass (`ewrChargeSource`, `lowFlowMeasure`, the filter's passes, τ, the outcome cut-offs and the 5 % / 20 % days, the ±15 % natural-MAR tolerance) keep the built defaults; the pass count is the first thing to check if base flow is switched on ([calibration-research.md § Provisional decisions](./calibration-research.md#provisional-decisions-on-the-hydrologists-questions-2026-10-01)). (settled 2026-10-12: one pass, engine 1.87.0)
- [x] **Client regression suite is thinner since N1** (fixed 2026-09-28,
      issue #68). The suite now compares the N1 columns against an **N1
      replay**: each farm with e < 1 runs with a demand factor of e, so it
      abstracts the workbook's F and returns r·G (β = 1), and the network
      downstream is the workbook's again (engine-audit.md § regression suite,
      N1). That restored about half the network comparisons N1 had skipped on
      the client catchment. The rest are N4: the one transfer's destination is
      near full, so the room cap moves less than the workbook's rule does, and
      no input can replay a transfer's volume. Both ends and anything below
      only one end stay skipped; below the join, outflow and inflow are
      compared again and only the day-dependent columns are skipped. Also
      found on the way: the suites read `data/client-catchment` only, while
      `pnpm seed:demo` writes `data/client-<name>-app/`, so on a machine set
      up by the seed they skipped. `WBT_CLIENT_CATCHMENT_DIR` now points them
      at an extract (run-locally.md).
- [x] **Validation scores are saved with a run** (issue #4). Apply stores the
      fit record (seed, objective, window, exclusions, the in-sample and
      validation scores) with the parameters, each run snapshots it, and the
      Runs page and run comparison show the validation scores beside the
      in-sample ones (model.md §2.10b). Calibration exclusions are stored too,
      and `runModel` passes them to the EWR agreement (model.md §2.9b).
- [x] **Data-quality limits:** outliers are 5× the 99th percentile for rain and
      10× for flow; flat-lines are 5 days for rain and, for flow, 14 to 90 days
      by the record's resolution and the flow (engine 1.12.0, a draft pending
      the hydrologist; model.md §2.10a). The
      catchment-rain checks (issue #2) flag a zero run with 60+ days in the
      series' six wettest months (180+ days without two years of data) and a
      water year below 50 % of the record's usual catchment / CHIRPS share.
      Are these right for these catchments? They're fixed in code
      ([model.md §2.10a](./model.md#210a-data-quality-do-the-observed-flow-records-agree));
      make them settings if the hydrologist wants to tune them.
      A simulated hydrologist review (2026-09-24; see "Issue #4 Phase 6"
      below) recommends:
      1. Make two limits editable in `settings.dataQuality`: the minimum
         wet-season zero-rain days and the CHIRPS ratio cutoff. Keep the
         sample-size floors as constants.
      2. **Check zero runs against CHIRPS:** if CHIRPS recorded at least half
         its usual rain over the run, call it "probably missing data";
         otherwise, "a long dry spell that may be real". This fixes the false
         alarms that fixed day-counts would raise in the semi-arid Karoo and
         Northern Cape.
      3. Judge a zero run by the rain the climatology would have put on those
         days (flag it at 25 % or more of mean annual rain, with 60 days as a
         secondary floor), not by how many days it lasted.
      4. Compare each year with a moving median of about ±5 years instead of
         one record-wide median, because the catchment/CHIRPS ratio drifts
         over decades.
      5. Scale the CHIRPS minimum: the larger of 50 mm and 25 % of median
         annual CHIRPS.

      Test the semi-arid defaults on a semi-arid gauge record with a known
      drought (e.g. 2015–19) before changing them. Do this after the CHIRPS
      fallback bias correction lands, because it uses these flags. Once
      CR-20 lands (below) a flagged zero run changes results, not just
      warnings, so a false alarm is no longer free: item 2 matters more.

      **Done (engine 1.20.0, issue #66):** the limits are
      `settings.dataQuality` (Settings → Data quality): the outlier factors,
      the flat-line lengths (rain, A-pan, the flow floor and cap), the
      minimum wet-season zero-rain days (1) and the low-vs-CHIRPS ratio
      cutoff (1), defaults unchanged; the sample-size floors stay constants.
      Recommendations 2–5 are built as settings, **off by default**:
      `zeroRunChirpsCheck` (2), `zeroRunRule: 'usualRain'` with
      `zeroRunUsualShare` 25 % and `zeroRunMinDays` 60 (3),
      `lowVsChirpsBaseline: 'moving'` (±5 years) (4) and
      `lowVsChirpsMinimum: 'scaled'` (5). Every rain consumer (zero-run mask,
      CHIRPS and rain-source factor fits, double mass, the Data tab) reads
      them, and a fit records them (`forcing.rainChecks`)
      ([model.md §2.10a](./model.md#210a-data-quality-do-the-observed-flow-records-agree)).
- [ ] **Data-quality alternatives as defaults.** The four alternatives above
      stay off until they are run on a semi-arid gauge record with a known
      drought (e.g. 2015–19; none is in the repo) and the hydrologist agrees.
      Trigger: such a record, or the hydrologist's answer. Then decide per
      alternative whether it becomes the default; a default change bumps
      ENGINE_VERSION with an engine-audit.md entry and the regression
      deviation list. Also for the hydrologist: the CHIRPS share that clears
      a zero run (50 %, `ZERO_RUN_CHIRPS_SHARE`) and the coverage it needs
      (50 % of the run's days) are constants; the ±5-year window and the 25 %
      scaled-minimum share are too.
      **Provisional decision 2026-10-01 (to be confirmed by the client's hydrologist):** keep all four off; deciding needs a semi-arid record with a known drought, which only the client can supply ([calibration-research.md § Provisional decisions](./calibration-research.md#provisional-decisions-on-the-hydrologists-questions-2026-10-01)).
- [ ] **CHIRPS bias correction (engine 0.7.0, audit B1).** CHIRPS that fills
      in for blank catchment rain is now scaled per calendar month by
      Σ catchment / Σ CHIRPS, fitted without the suspect catchment rain the
      issue #2 checks flag ([model.md §2.4b](./model.md#24b-chirps-fallback-bias-correction)).
      **Done (engine 0.18.0): the fit follows the zero-rain decisions.** A
      flagged run treated as missing is left out day by day (the rest of its
      water year stays in), kept-dry days stay in as confirmed readings, and
      a keep-dry that bias-corrected CHIRPS contradicts (more than max(50 mm,
      25 % of the usual annual rain) over its kept days) leaves its year out
      and warns. Low-vs-CHIRPS years are still left out whole. The run's
      `chirpsCorrection`, summary CSV and run comparison (`chirpsFit`) say
      what was left out. Confirm the guard's limits with the hydrologist.
      Confirm with the hydrologist:
      - linear scaling per month, versus quantile mapping (which also fixes
        the wet-day count and intensities that drive GR4J's event response);
      - the minimum sample (90 shared days and 50 mm of CHIRPS per month,
        else the pooled factor) and the 0.25–4 clamp;
      - whether a neighbouring gauge should fill gaps before CHIRPS does.

      The issue #4 phase 6 GR4J-vs-legacy comparison can no longer be re-run:
      engine 1.0.0 removed the legacy model (issue #16). The last client
      record of legacy against the workbook is the regression run on engine
      0.45.0 (`run.test.ts`, engine-audit.md § Regression suite).
      **Provisional decision 2026-10-01 (to be confirmed by the client's hydrologist):** keep linear monthly scaling as the default, the sample and clamp limits; the quantile map stays opt-in, recommended where a month has ≥ 30 wet days on both sides ([calibration-research.md § Provisional decisions](./calibration-research.md#provisional-decisions-on-the-hydrologists-questions-2026-10-01)).
- [ ] **Multi-day rain accumulations (issue #2, audit B4). Built (engine
      0.20.0, model.md §2.4d): detection, spreading by bias-corrected CHIRPS
      (default on), keep-as-recorded and listed windows in Settings → Rain
      gaps and CHIRPS, the run warning, `summary.rainAccumulation`, the
      `rain_catchment_spread` column, the summary CSV block, Data-tab shading,
      run comparison and fit provenance.** Still open, for the hydrologist
      (engine-audit.md question 10): (1) confirm the thresholds (20 mm; 3 days;
      CHIRPS ±1 day < 25 %; CHIRPS over the run ≥ 50 %; 3 to 7 blank days) against
      the station's observer logs or "accumulated" flags, if the source files
      have them; (2) some detected windows read far less than CHIRPS over
      them. An unread gauge loses catch to evaporation and overflow, so decide
      whether such a window's total should be scaled up, or its days treated
      as missing instead of spread. The durable fix is an under-catch rule
      with its own threshold (the window's total against corrected CHIRPS),
      once the hydrologist says which; until then the gauge total is kept.
      Trigger: the hydrologist's review of issue #2.
      **Provisional decision 2026-10-01 (to be confirmed by the client's hydrologist):** keep the thresholds and the gauge total as recorded; confirming any one window needs the station's observer logs (client data).
      **Blank outages (issue #90 Q31, issue #393), built in engine 1.70.0:** a blank stretch counts towards a run only up to 7 days (`ACC_MAX_BLANK_DAYS`); days listed as missing count as blank; a ≥ 20 mm reading straight after a longer outage that passes the CHIRPS tests is set aside as missing (CHIRPS fills it, out of the fit, warned). Provisional (operator, 2026-10-03), to be confirmed by the hydrologist with the limit itself (it rests on reasoning, not a source; model.md §2.4d).
      **Only blank days make a run (issue #90 *Multi-day rain accumulations*, issue #523 A2), built in engine 1.84.0:** a recorded 0 ends the run and is never part of a window, so 0 mm days followed by 20 mm or more is real rain on its day; the 92-day cap now bounds only an outage reading's CHIRPS test (model.md §2.4d). Threshold item (1) above no longer includes a cap on a window.
- [x] **`verify/` follows the blank-outage rule (engine 1.70.0, model.md §2.4d).** *Done (issue #393): (1)–(3) and the probe are in `verify/` (`outage-reading-set-aside`, `short-blank-run-window`, three mutants); (4) stays out of scope while the harness refuses `keepReadings`/`addAccumulations`.*
      `verify/model.py` `detect_accumulations` counts every blank day back
      from a reading like a zero. It needs: (1) the run to stop at a stretch
      of more than 7 days blank or listed as missing (measured whole; the
      detection reads listed-missing days as blank), so the window is only the
      days after it; (2) a reading with an outage straight before it (no run)
      judged by the same tests over the outage's last 92 days (the day before
      left out), and, when it passes, added to the days set aside (CHIRPS ×
      factor, then forecast) and to the fit's left-out days, not spread; (3)
      in accumulation mode `'asRecorded'`, kept on its day but still left out
      of the fit; (4) `keepReadings`/`addAccumulations` as for any detection
      (the harness refuses those today). A probe: 150 blank days ended by
      30 mm (the `item 11 (b)` case in `open.behaviour.e2e.test.ts`). The probe
      `accumulation-window-run` (zeros only) is unaffected. Trigger: the next
      `verify/` change, before engine 1.70.0 ships.
- [ ] **Zero-rain runs treated as missing (CR-20, issue #2; the hydrologist's answer is on #46). Built
      (2026-09-24): engine, API and CSV export landed in engine 0.15.0
      (audit B2, model.md §2.4c), then the Settings section, the Data tab
      shading and the help entry (ui.md), then `zeroRainRuns` in a fit
      record's `forcing` (fit provenance), so a change flags "Forcing changed
      since fit". Engine 0.18.0 added the double-mass check and made the
      CHIRPS fit respect keep-dry (end of this item). Engine 0.20.0 handles
      the multi-day accumulations some of these runs end in (audit B4,
      model.md §2.4d): the reading's total is spread over the run by CHIRPS
      instead of being kept on its day while CHIRPS also fills the run, which
      counted that rain twice (the item above). Still open: the hydrologist's
      answer on the flagged runs.** The issue #2 checks find runs of zero catchment rain
      that look like missing data, but they only warn. A 0 is a reading, so
      those days still run dry and CHIRPS never fills them. A flagged run can
      coincide with substantial CHIRPS rain (details in the private source
      repo). The plan:
      1. **Engine:** when picking rain used (model.md §2.4, column R), a day
         inside a flagged zero run counts as blank. Bias-corrected CHIRPS
         (§2.4b) then fills it, then forecast rain. Stored catchment rain is
         never changed. Minor `ENGINE_VERSION` bump.
      2. **Setting** `settings.zeroRainRuns`: `mode` `'missing'` (default)
         or `'asRecorded'`, plus two date-range lists. `keepDry` holds
         flagged runs the hydrologist confirms as real dry spells. `missing`
         holds extra ranges to treat as missing, e.g. the bad days inside a
         low-vs-CHIRPS year. They're saved in project settings, so each run's
         snapshot reproduces them.
      3. **Visible:** a run warning lists the filled ranges, their days and
         mm (raw → corrected). Results carry a per-day infilled-rain flag,
         the first slice of CR-18 in the same shape as WP-1.32's `filled`
         mask. Filled days are shaded on the daily rain chart. Settings →
         Data quality edits the mode and the lists.
      4. **Audit trail:** a finding in engine-audit.md; the affected columns
         go on the client catchment regression suite's deviation list;
         model.md §2.4/§2.4b/§2.10a, ui.md, api.md and the help text are
         updated with the code.

      Why default on: a false positive costs little, because in a real
      drought CHIRPS is dry too and filling it adds little rain. A missed
      gap runs a whole wet season dry. Rejected: fixing it in the importer
      (hides the change, and CSV uploads bypass it) and filling from
      climatology (smears rain over every day and loses storm timing).
      Still ask the hydrologist to confirm the flagged runs
      ([plan.md § Questions, *Zero-rain runs*](./plan.md#questions-for-the-client)). Out of
      scope: low-vs-CHIRPS years are never blanked whole; the `missing`
      list covers them once the hydrologist names the bad days.
      **Double-mass check against CHIRPS: done (engine 0.18.0, audit B3,
      model.md §2.10a).** Water-year totals, up to two breaks, a data check,
      a Data-tab chart, a summary-CSV block and a run warning when CHIRPS
      fills an era whose ratio differs from the fit. It only warns; the
      response to a real break is the *CHIRPS fit period* item below (done,
      engine 0.29.0). The
      same release made the CHIRPS fit leave flagged runs out day by day and
      keep kept-dry days in (the *CHIRPS bias correction* item above).

      **Simulated review (2026-09-24), a draft for the real hydrologist, not
      sign-off.** A `persona-hydrologist` review
      (`reviews/persona-hydrologist-zero-rain.md`, gitignored and local only,
      because it quotes client numbers) judged the flagged runs to be
      missing data, not real dry spells. It suggested listing some adjacent
      days as `missing` too, and an accumulation check (a very large reading straight after a zero or
      blank run, on a day CHIRPS is dry). None of this is applied: the
      hydrologist decides what to list
      ([plan.md § Questions, *Zero-rain runs*](./plan.md#questions-for-the-client)).
      **Provisional decision 2026-10-01 (to be confirmed by the client's hydrologist):** keep treating flagged runs as missing; which runs are real dry spells needs the station's records (client data).
- [x] **CHIRPS fit period / per-segment factors (tracked from audit B3,
      2026-09-24; done, engine 0.29.0, issue #40 (a)).** The double-mass
      check (model.md §2.10a) can find the catchment / CHIRPS ratio breaking
      part-way through a record, but the CHIRPS factors were one set
      fitted over all eras, so a gap in the latest era was filled with a
      blend of older ratios. `settings.chirpsFitPeriod` now chooses: `'all'`
      (the default, unchanged) or water-year ranges, each with a reason (one
      set per range, fitted only on its years; years outside every range stay
      out of every fit; a gap takes the nearest range). Following the issue
      #40 amendments, the double-mass breaks only *propose* ranges
      (`proposeChirpsFitRanges`, Settings → *Propose from the double-mass
      breaks*) for the hydrologist to check: there is no automatic
      `'segments'` mode. The minimum sample and clamp hold per range,
      falling back to the range's pooled factor, then all the ranges'.
      `missing` and filled days stay out of every fit. Recorded, with each
      fit's reference window, in `summary.chirpsCorrection.fitPeriod`, the
      summary CSV, run comparison and fit provenance
      (`forcing.chirpsFitPeriod`, `forcing.chirpsFactors`; a change flags
      "Forcing changed since fit"); the double-mass run warning names the
      range whose factors filled each gap; Settings → Rain gaps → CHIRPS gap
      filling → *Fit ranges*
      ([model.md §2.4b *Fit period*](./model.md#fit-period-and-per-range-factors-engine--0290-issue-40)).
      Never applied silently: the default stays `'all'`. CHIRPS version
      provenance was issue #40 (c); the per-period rain source and 08:00
      aggregation are the next item.
- [x] **Per-period rain source (done, engine 0.30.0, issue #40 (b) and its
      amendments).** `settings.rainSource` lists periods whose catchment rain
      comes from a second catchment-rain kind, `rain_catchment_alt_mm`, ×
      monthly factors: fixed with their provenance (source, dates fitted on,
      method), or `'fit'` against a reference that doesn't contain the gauge
      (a new gauge-free kind, `rain_reanalysis_mm`; CHIRPS is refused once
      the period says CHIRPS ingests the gauge) over a named reference era,
      recording both ratios' windows. Gaps fall through to a named fallback
      (default CHIRPS × the fit-period factors; or reanalysis × its own
      era's factors), then forecast. The primary days in a period stay out
      of every fit (a test pins a replaced period at 10 × CHIRPS). Per-day
      `rain_source` column, `summary.rainSource`, a warning per period, a
      summary CSV block with the reasons, run comparison
      (`RunComparison.rainSource` and a settings line), fit provenance
      (`forcing.rainSource`, "Forcing changed since fit"), Settings → *Rain
      source periods*. Sub-daily uploads are added up into 08:00–08:00 days
      booked to the start day (or midnight days), recorded on the series
      (`time_series.day_boundary`, 033) and guarded against merging the
      other window
      ([model.md §2.4e](./model.md#24e-rain-source-periods-engine--0300-issue-40-b)).
- [x] **A separate PE input for GR4J (done, engine 0.31.0, issue #39).**
      One A-pan row drove crop demand, dam evaporation and GR4J's PE.
      `settings.pe` now picks GR4J's PE: `{ kind: 'pan' }` (pan coefficient
      × A-pan, the default and what every earlier run did, byte-identical)
      or `{ kind: 'monthly', mm, source }` (12 water-year values entered
      directly, e.g. a station FAO-56 ET₀, with a required source). Demand
      and dam evaporation still read A-pan. Fit provenance
      (`forcing.pe`, "Forcing changed since fit"), run comparison, scenarios
      (`settings.set` `pe`), the ensemble (no pan shift under a monthly PE)
      and `pnpm pan-sensitivity` (refuses a monthly PE) follow it. Settings
      → Flow calibration also has an FAO-56 Table 5 helper that suggests the
      pan-coefficient row from monthly RH, wind, siting and fetch; it only
      fills the form, and (engine 0.31.1) writes where the values came from
      into the row's `panCoefficientSource` note, which fits record
      ([model.md §2.4a](./model.md#24a-rain-to-flow-gr4j-engine--050-issue-4)).
- [x] **A daily A-pan evaporation series (done, engine 0.38.0, issue #45).**
      Series kind `evap_apan_mm` (mm/day), uploaded through Add data like
      rain. On the days it has a value ≥ 0 it replaces the monthly A-pan
      mean for crop demand, dam evaporation and GR4J's PE under
      `pe.kind: 'pan'`; other days use the monthly mean, counted in
      `summary.apanDaily` and a run warning. No series, byte-identical
      results. Settings → Demand says which source A-pan comes from
      ([model.md §2.3a](./model.md#23a-daily-a-pan-evaporation-engine--0380-issue-45)).
- [x] **Fit provenance of the daily A-pan series (done, engine 0.40.0).**
      The fit record's `forcing.apanDaily` keeps the start, length and
      SHA-256 of the daily A-pan series the fit ran on (null = none);
      `fitRecordStatus(settings, record, { apanDaily })` sets
      `apanDailyChanged` (and `forcingChanged`) when it was added, replaced
      or removed since a GR4J fit under pan coefficient × A-pan, with its own
      caveat. Settings hashes the project's series, the Runs page, report and
      run comparison read each run's snapshot `valuesSha256`
      ([model.md §2.10b](./model.md)).
- [x] **Quantile-map a replacement gauge's daily intensities
      (calibration-research.md §4, *Check daily intensity*; done, engine
      1.21.0, issue #66).** Every rain-source period now reports the share
      of its rain on heavy days (≥ 20 mm) and its wet days against the
      primary record's in a reference era, and warns when the heavy-day
      shares are more than 5 points apart; an opt-in per-period
      `quantileMap` maps the scaled gauge's wet days onto the primary
      record's, month by month (else by season, else not at all, at 30 wet
      days), keeping every year-month's total. The default (no map) runs
      exactly as before ([model.md §2.4e *Daily
      intensity*](./model.md#24e-rain-source-periods-engine--0300-issue-40-b)).
- [x] **CR-23: quantile-map the CHIRPS gap fill (done, engine 1.53.0).**
      Opt-in `settings.chirpsQuantileMap`: fitted with the monthly factors
      on the §2.4b fit period's shared days, CHIRPS' wet-day rate matched to
      the catchment's and its wet days mapped onto the catchment's, per
      calendar month (else season, else the factor alone, with a warning),
      each calendar month's corrected total kept. Pinned with the factors,
      recorded in a fit's forcing, compared in "What changed". Off by
      default: a run without it is unchanged ([model.md §2.4b *Quantile
      map*](./model.md#quantile-map-engine--1530-cr-23)).
- [ ] **Confirm the daily-intensity defaults with the hydrologist (issue
      #66, and CR-23's CHIRPS gap map, engine 1.53.0).** Built on documented
      defaults: a heavy day is ≥ 20 mm; the check warns beyond 5 share
      points; a wet day is ≥ 1 mm; both maps work by calendar month, pooling
      the 3-month season below 30 wet days on either side and leaving a
      thinner season unmapped (the CHIRPS map then takes the monthly factor
      alone and warns). Also whether a replacement gauge's map should
      adjust wet-day frequency as the CHIRPS map does (it doesn't: it keeps
      each month's wet days and total, so a gauge wet on fewer days keeps
      part of its heavy-day excess; the CHIRPS map dries CHIRPS' extra wet
      days, since CHIRPS is the one wet too often), and whether the CHIRPS
      map should be on by default once confirmed. Trigger: the
      hydrologist's answer, or the first client run with either map on. The
      shared constants are in `packages/engine/src/quantileMap.ts`, the
      heavy-day ones in `rainSourcePeriods.ts` ([model.md §2.4b *Quantile
      map*](./model.md#quantile-map-engine--1530-cr-23)).
      **Provisional decision 2026-10-01 (to be confirmed by the client's hydrologist):** keep the defaults as built, the gauge map keeping wet-day counts and the CHIRPS map opt-in ([calibration-research.md § Provisional decisions](./calibration-research.md#provisional-decisions-on-the-hydrologists-questions-2026-10-01)).
- [x] **Help text read-through** (`frontend/src/lib/help/tips.ts`,
      `articles.ts` and `farmer.ts`; issue #76, 2026-09-27). A
      `persona-hydrologist` pass checked every entry against the engine;
      19 fixes, each verified in the code: the water account, balance check
      and water balance now list groundwater, lost seepage, depletion and
      the storage reset; outflow, dam storage and spill the dam release;
      demand and supplied the demand objects (and supplied is abstracted,
      not delivered); days EWR not met for a unit; WR90/WR2012 publish
      S-pan, not A-pan (also fixed in model.md §7); `run.rain_used` moved
      off the rain threshold (no threshold under GR4J); forecast rain only
      past the record in a forecast run; the WR2012 rainfall scaling is a
      choice; the borehole trigger level; the dam-rain double count (N2);
      farmer-view "measuring points … checked for the reserve" (Afrikaans
      re-translated and re-checked). **Pending the client's hydrologist**
      (persona drafts, tracked on #46 with D10): base flow described via the Lyne–Hollick filter,
      not GR4J's routing store; the Reserve set for a target category A–D;
      "IFR" as the older term. **Provisional decision 2026-10-01:** all
      three kept, and D10's narrow no-break space too; the `ewr` article now
      names the Act's term (the Reserve, its ecological part) and the
      `ecological-category` article says E and F aren't management targets.
- [x] **Curtailment "Demand left %"** is bounded 0–100 and shows "no
      demand" / "—" below 1 m³/day (Q13, engine 0.17.0).
- [x] **Issue #46 persona drafts, four changes built** (engine 1.11.0,
      2026-09-27; drafts from the licensing-authority and hydrologist
      personas, **pending the client's hydrologist**, who may reverse any
      of them on #46): (1) an optional `naturalMarMcm` on a Reserve rule
      table (engine, settings API, `ewrRule.set`, the rule-table editor;
      settings JSON, no migration) and a run warning when the percentile
      comes from the run and the run's natural MAR is more than ±15 %
      (`EWR_NATURAL_MAR_TOLERANCE`, a judgement) from it, model.md §2.9c;
      (2) the annual assurance of supply counts complete water years only,
      with `partWaterYears` saying how many part years were left out,
      §2.11a; (3) the review triggers' lowest band runs from the lowest
      total storage on record for the review date instead of empty dams,
      §2.15a. Still open for the hydrologist: whether `naturalSource`
      should default to `table` (or be a required choice) where the gazette
      publishes a natural curve, the 15 % itself, and the minimum vs a 5th
      percentile (≥ 20 years) for the lowest band. (4) A high-flow
      component's peak is labelled the **daily-mean** peak in the editor
      (a gazette gives an instantaneous one, BBM manual WRC TT 354/08
      §21.3), and the run warns when natural flow has no event in more
      than half the water years (`EWR_HIGH_FLOW_NATURAL_MIN_SHARE`),
      §2.9d. Open: whether the engine should take the gazette's
      instantaneous peak and a per-site peak-to-daily ratio instead.

**Round 7's modelling follow-ups (issue #523 F2, PR #527, 2026-10-12).**
The refit was reported privately to the hydrologist (client data stays in
the private source repo); these are what it left open:

- [ ] **The PE level.** The hydrologist chooses, from the private refit
      report, which pan the client catchment's PE stands on (A-pan with the
      project's coefficient, or S-pan). Fix: record the choice in the
      project's settings and in calibration-research.md. Trigger: the
      hydrologist's answer.
- [ ] **An S-pan PE preset, only if S-pan is chosen.** `fit-sweep` already
      compares A-pan and S-pan with a per-month coefficient (F1 was not
      needed), but the app has no preset for it. Fix: an S-pan entry in
      `PAN_COEFFICIENT_PRESETS` that fills the monthly factors and records
      their source, with an `ENGINE_VERSION` bump if it changes a run, and
      model.md §2.4a. Trigger: the hydrologist picks S-pan.
- [ ] **X1's upper bound.** Whether GR4J's X1 bound in the fit
      (`CalibrationBounds`) is wide enough at the chosen PE level, or
      constrains the fit there. Fix: widen or confirm the bound, documented
      in model.md §2.10b. Trigger: with the PE-level choice.
- [ ] **A refit with per-unit rain.** Fit again with each unit's own rain
      (`settings.unitRain.mode = 'perUnit'`, #526) to see whether it
      changes the parameters or the scores. Fix: a private refit report,
      and the project's settings if the hydrologist adopts it. Trigger:
      #526 is in the client project's release, after the PE-level choice.
- [ ] **A second-seed check of the non-parametric fits.** Both
      non-parametric fits (`kgeNp`) landed exactly on X4's bound, 2.00,
      which may be the optimiser stopping at a bound rather than an optimum.
      Fix: rerun them with another seed and more starts (`fit-sweep
      --seed --starts`); if X4 stays pinned, review its bound with X1's.
      Trigger: before anyone relies on those fits, and with the refit above.

## Issue #4 Phase 6: simulated review findings (2026-09-24)

The `persona-hydrologist` and `persona-licensing-authority` agents answered
the six Phase 6 questions in issue #4. Their full reports are in
`reviews/persona-*-phase6.md`, gitignored and local only, because they quote
client numbers. **These are simulated reviews: a pre-filled pack for the real
hydrologist and a CMA official, not sign-off.** Nothing below is recorded as
a decision in `docs/plan.md` (D3).

**Recommendation to put to the hydrologist.** Make GR4J (with X2 = 0) the
default, and don't build the IHACRES-CMD benchmark (Phase 7) first. Three
conditions come before any client numbers:
- [x] **CHIRPS fallback bias correction.** Raw CHIRPS can read well below
      the station catchment rain, so fallback years would produce too little
      flow under a water-conserving model. **Landed in engine 0.7.0**
      (audit B1, [model.md §2.4b](./model.md#24b-chirps-fallback-bias-correction)):
      monthly factors, on by default. The re-run of the comparison and the
      hydrologist's confirmation are the open item under Hydrologist above.
- [ ] **Make the logger fit identifiable, keeping the logger as the target.**
      A calibration record alone may not pin down every GR4J parameter
      (details in the private source repo).

      **Resolved (2026-09-24): don't recalibrate on the gauge.** It isn't a
      comparable record (reasons in the private source repo).

      **Plan**, in order:
      1. **Constrain the logger fit with information about *this*
         catchment.** Switch on the Phase 8 WR2012 soft penalty on MAR for
         the client catchment, and record its weight. Where published
         natural-MAR estimates disagree, use the band between them, not one
         value. Also run a fit bounded to Perrin's 80 % ranges. Report both
         fits beside the free fit.

         **Landed in code (2026-09-24):** the WR2012 calibration penalty
         (`settings.wr2012.calibrationPenalty`, model.md §2.10c) takes an
         optional MAR band (`marLowMm3` / `marHighMm3`) instead of one
         target — zero inside it, a soft pull towards the nearer bound
         outside it — for exactly this "two disagreeing published estimates"
         case, validated (both bounds or neither, low ≤ high) by a shared
         engine function the backend and the Settings form both use, and
         recorded in the fit record and run comparison's *What changed*.
         Automatic calibration also takes a `bounds: 'wide' | 'typical'`
         option (a "Bounds" select in Fit automatically), the second
         restricting the search to Perrin et al.'s 80 % ranges; it's recorded
         on the fit record too. Free / typical-bounds / band / both fits
         on the client record, with their scores, are in the private source
         repo (the repo is public).

         What the fits show is in the private source repo. The durable fix
         is still item 3, the proxy-basin prior. Item 2 is still open; item 4
         has landed.
      2. **Use the gauge as a regional wet/dry index only.** Use it to rank
         water years for the dry→wet test design and the Phase 9 forcing,
         never as a calibration or validation target for this river.
         **Done (engine 1.19.0, issue #65):** the dry → wet test ranks water
         years by the reference gauge's water-year mean flow when it covers
         them (`rankYearsBy`, the default when a reference exists), falls
         back to the record's own flow with a note, and never scores it
         (tested); `differential.rankedBy` is in the report and fit record and
         shown beside the test. The Phase 9 ensemble has no year ranking (its
         held-out split is chronological), so nothing changes there
         (model.md §2.10b).
      3. **The durable fix for parameter uncertainty is a proxy-basin model.**
         Build a gauged neighbouring catchment as its own project in the
         app, with its own rain, farm dams and irrigation, and calibrate it
         on its gauge record. Then compare its fitted X1–X4 with the logger
         fit: this is regionalisation by spatial proximity (Oudin et al.
         2008).
         - If the neighbour's parameters are better constrained than the
           logger fit's, use the neighbour's as a prior. That brings a
           longer record into the fit honestly.
         - It needs the neighbour's rain record and development data, and it
           depends on WP-1.21 (dam evaporation) and WP-1.33 (other water
           users).
      4. ~~**Importer fix.**~~ **Done (2026-09-24).** `scripts/wbt-import`
         always mapped the workbook's gauge column to `flow_observed_m3s`,
         which is wrong where that column is a gauge on another catchment.
         The default is unchanged (the column may really be the catchment's
         own gauge), but `extract_project.py --gauge-as-reference
         [--gauge-scaling-from YYYY-MM-DD --gauge-scale-factor F]` now
         imports it as a new `flow_reference_m3s` series ("Reference gauge
         (other catchment)") with any area scaling undone. The engine never
         reads that kind
         ([model.md §2.10](./model.md#210-calibration-statistics-flow-calibration-cfg)).
         `pnpm seed:demo` can use it per workbook, taking the scaling from
         `WBT_GAUGE_SCALING_FROM` / `WBT_GAUGE_SCALE_FACTOR` outside the repo.
      5. **Confirm the modelled area.** Where published catchment areas
         disagree, ask the hydrologist which is right.

      The hydrologist still signs off the logger as the target (#1). This
      plan doesn't need them to settle a conflict.
- [x] **Fix the monthly pan coefficient (A-pan → PET) before calibrating.**
      Done 2026-09-24 (model.md §2.4a, §2.10b): it is never a calibrated
      parameter (guard test); a fit records the forcing it ran under (pan
      coefficient, A-pan, CHIRPS bias correction) and shows "Forcing changed
      since fit" when any differs; Settings offers generic / winter-rainfall /
      summer-rainfall presets (indicative, FAO-56 Table 5 classes) and a run
      warns outside 0.6–0.85. `pnpm pan-sensitivity <project.json>` runs GR4J
      at 0.60 / 0.70 / 0.85 and the winter preset, fixed and refitted. Its
      results on the client catchment are in the private source repo.
      Still open: the hydrologist picks the monthly values (Q4 below);
      the PE level itself was decided with #13 (plan.md, 2026-09-26).
- [x] **Fit GR4J for the client project.** The client
      project never had fitted GR4J parameters (it ran on the defaults).
      **Refitted 2026-09-25 on engine 0.20.0** (after the rain fixes of
      issue #2), results in the private repo's `Research/`: the pan
      coefficient preset, the bounds and the validation scores, each with
      its reasoning, are recorded there. As for every client figure, the
      results carry their uncertainty (Phase 9).
      Applied to the local project only; a revised A-pan level (#13) would
      change the fit.

**Answers to put to the hydrologist and the CMA** (the full reasoning is in
the reports):
- **Q1: model on record.** GR4J is fine as the daily impact model, but every
  evidence run must carry the WR2012 comparison. (The persona called Pitman
  desirable, not mandatory; the app removed it as an input in engine 0.10.0,
  audit P1.) Legacy is not acceptable as evidence at all, because it
  doesn't conserve water (H1). If both models run, declare the primary one
  before seeing results. (Settled: engine 1.0.0 removed legacy, so GR4J is
  the only model, issue #16.)
- **Q2: WR2012.** Always report it; never make it a hard constraint. Keep
  the soft MAR penalty off by default and record its weight when it's on
  (an applied fit's record keeps the weight and the MAR ratio with and without it).
  Flag a simulated MAR that differs from WR2012 by more than 10 %, 25 % (or
  15 % wetter) or 50 %. Those bands are persona judgement for a CMA official
  to confirm. Phase 8 has landed to these criteria (engine 0.6.0; the MAR
  band followed in 0.8.0, model.md §2.10c). Three pieces are deferred: a
  written explanation stored with each run, the WR2012 block in the CSV
  export, and tagging the help entries as South Africa-only.
- **Q3: other upstream use.** The persona's "probably yes" was withdrawn:
  it rested on the workbook's gauge (see above). The question stays open
  for the hydrologist. Still do WP-1.21 (dam evaporation) and WP-1.33 (other water
  users) before a final calibration, because they are real modelled
  processes.
  - [x] **Gap:** development (dams, abstraction) can't vary over time within
        a run. Done (engine 1.30.0, issue #67, model.md §2.7g): a dam in
        service from a date, abstraction from a date, and capacity lost to
        sediment from a survey date.
- **Q4: pan and lake factors.** These are two separate settings. PET uses a
  monthly A-pan coefficient (FAO-56 range 0.35–0.85), or from engine 0.31.0
  a monthly PE row entered directly (`settings.pe`, model.md §2.4a). Dams use WR90 lake
  factors, which are **S-pan** based; the roadmap WP-1.21 spec is now
  corrected. The WR90 monthly lake factors have been read (engine 1.49.0:
  national monthly values, not per evaporation zone, as reproduced by
  Taljaard 2023 Table 2-3) and are offered as presets converted to A-pan
  (model.md §2.7a item 4); which one the client takes is in § Hydrologist.
- **Q5: split-sample periods.** Split-sample, dry→wet, and an independent
  instrument. Cross-record validation has landed, and so have stored
  exclusions (whole water years or date ranges, each with a required reason;
  model.md §2.10) and fit provenance: an applied fit is saved with its seed,
  objective, window, exclusions and validation scores, each run snapshots
  it, and a hand edit after Apply marks it "parameters edited since fit"
  (model.md §2.10b). The Runs page shows the in-sample score next to those
  validation scores.
  - [x] Shade excluded periods on the Runs hydrograph. **Done (2026-09-28,
        issue #65):** the hydrograph tints the run's own calibration
        exclusions (from its settings snapshot, never the project's current
        ones) with a text key listing each period and its reason (ui.md,
        `runs/exclusionShading.ts`).
- **Q6: uncertainty.** SA Reserve practice uses confidence ratings and
  assurance rules, not a numeric band. Show monthly compliance against the
  EWR assurance rules, not a raw count of days below the EWR (done, engine
  0.21.0, below). Phase 9 criteria are below.

**Open items (not yet started):**
- [x] **Phase 9: uncertainty bands.** Done 2026-09-25, engine 0.26.0,
      migration 014 ([model.md §2.10e](./model.md#210e-uncertainty-bands-engine--0260-issue-4-phase-9),
      [ui.md](./ui.md), [run-comparison.md](./run-comparison.md)). A seeded
      Latin hypercube over the free parameters (log-uniform across a
      decade or more), a ±0.1 pan-coefficient shift, station-with-infill vs
      CHIRPS-only rain and gauge vs logger; member 0 is the run itself.
      Kept by stored thresholds (KGE′ ≥ 0.5 before the split date, WR2012 up
      to *query* and inside the MAR band, low-flow bias ±50 %), diffed in the
      Runs-tab history and run comparison; coverage of the held-out half per
      record (warning below 70 %); no percentiles below 30 kept; bands on
      every output below plus the monthly Reserve compliance rate; paired
      B − A bands in run comparison; one model per ensemble. The database
      draws the seed and keeps every start; the server regenerates the
      sample and re-runs member 0 and three random members before storing
      (licensing, issue #15: bands can't be cherry-picked). The ensemble
      runs in the calibration worker: 300 members take 8–16 s on the example
      catchments. Defaults to confirm: plan.md question 18.
      Criteria it was built to (assessor):
      - The ensemble comes from a seeded sample across the parameter bounds
        (Latin hypercube or DDS-AU), **not** the optimiser's search path.
      - The ensemble also varies the pan coefficient, the rain source and the
        observed record (hydrologist).
      - A parameter set is kept only if it passes stored, diffed thresholds:
        a skill score, the Phase 8 WR2012 bounds, and a low-flow check.
      - Report how many held-out observations fall inside the band, with a
        warning below 70 %.
      - Show no percentiles with fewer than 30 accepted members.
      - 5–95 % bands on EWR days not met (monthly and total), shortfall
        volume, curtailment per farm, annual volumes and MAR.
      - Paired bands on the difference between a run and its baseline (the
        application's extra impact).
      - Monthly flow-duration curves against the EWR line.
      - A band per runoff model, never pooled.
      - Seed, method, thresholds, the kept parameter sets and the
        percentiles are stored and reproducible.
      - The decision rule is printed next to the band.
- [x] **EWR compliance by the Reserve's assurance rules**, monthly, as the
      headline instead of raw days-not-met (hydrologist Q6). Done 2026-09-25,
      engine 0.21.0 ([model.md §2.9c](./model.md#29c-ewr-compliance-by-the-reserves-assurance-rules-engine--0210-hydrologist-q6)):
      an optional rule table per EWR site (Settings, paste from a
      spreadsheet), monthly compliance at the requirement the month's natural
      flow selects, the FDC check, the headline card, the Reserve compliance
      panel, a summary CSV block and run comparison. The method choices are
      plan.md question 17 for the hydrologist.
      - [x] **Daily charge from the rule table.** Built as an opt-in
            setting, engine 1.3.0 (issue #64,
            [model.md §2.9c](./model.md#29c-ewr-compliance-by-the-reserves-assurance-rules-engine--0210-hydrologist-q6)):
            `settings.ewrChargeSource: 'ruleTable'` feeds each rule-table
            site's `ewr_rule` requirement to attribution and curtailment in
            place of the pragmatic EWR (the pragmatic EWR outside complete
            months and at sites without a table), stored as
            `ewr_charge_shortfall`; the default stays `'pragmatic'`. Left
            for the hydrologist and the assessor: which is the default
            (plan.md question 17).
      - [x] **Uncertainty on compliance.** Phase 9's bands include the
            monthly Reserve compliance rate per site beside days not met
            (engine 0.26.0).
      - [x] **Low flows and high flows (WP-3.7, engine 0.33.0).** The DRM
            low-flow table beside a total table and freshet / flood
            components per site, entered by paste or CSV, with a heat map
            per site ([model.md §2.9d](./model.md)). Method choices pending
            the hydrologist (plan.md question 17).
      - [x] **Low flows on base flow.** Built as an opt-in setting, engine
            1.3.0 (issue #64, [model.md §2.9d](./model.md)):
            `settings.lowFlowMeasure: 'baseflow'` judges a low-flow
            requirement on the month's base flow from a three-pass
            Lyne–Hollick filter (α 0.995, Smakhtin & Watkins 1997; one pass
            from engine 1.87.0, after Hughes, Hannart & Watkins 2003); the
            default stays the month's total volume. Engine ≥ 1.6.0 filters
            each month over its own days and the 730 before it only, so a
            completed month's base flow never moves with later days and a
            resumed run's is the uninterrupted run's to the bit (the
            snapshot, format 2, carries those days). Left for the
            hydrologist: which measure a Reserve monitoring report uses, and
            the filter parameter (plan.md question 17).
      - [x] **Site source and confidence labels (WP-3.7 UI)** (engine
            1.5.0, issue #64). An optional typed `sourceKind`
            (`gazetted` | `desktop` | `other`) on `EwrRuleTable`, checked
            by the engine, the settings API and the rule-table editor; the
            Reserve panel and the printed report put the confidence line
            ("Desktop estimate, low confidence", "Gazetted Reserve") before
            the source, and run comparison lists it changing. The "changed
            table in red as a baseline assumption" part is the scenario op
            `ewrRule.set` (engine ≥ 1.6.0): always baseline, and the
            scenario list and the compare page's overrides show the table
            it sets and the one it replaces, each with its confidence line.
- [x] **Nominated evidence run** (2026-09-25, migration 010). An editor
      nominates a run as evidence with a required reason; the history is
      append-only in the database (who, when, runoff model and engine version
      stamped by a trigger), nominated runs can't be deleted or trimmed, and
      the Runs tab, run header, compare and summary CSV show it, with a
      warning when a later run uses another runoff model
      ([data-model.md](./data-model.md), [security.md](./security.md)). The
      assessor rated this Medium.
- [x] **Hydrologist plausibility checks** (as run warnings or a report).
      Done 2026-09-25, engine 0.25.0
      ([model.md §2.10d](./model.md#210d-hydrologist-plausibility-checks-engine--0250-issue-4-phase-6)):
      `RunSummary.plausibility`, run warnings, a *Plausibility checks* block
      in the summary CSV and a lazy-loaded panel on Runs & results
      ([ui.md](./ui.md)):
      - natural flow ≥ impacted observed flow + modelled abstraction in every
        water year (A = natural − simulated outflow, split into use, dams and
        land cover; 10 % of the observed volume allowed for gauging error,
        floor 1 % of the record's mean; judged with 300+ observed days);
      - EWR days reported separately for good-rain and fallback-rain years
        (a fallback year has more than half its rain, or its days, from
        CHIRPS, forecast, spread or blank days), with the Reserve months met
        split the same way; warns at a 10-point difference;
      - a double-mass curve of gauge flow against rain, to tell new upstream
        use from a failing gauge (the rain-vs-CHIRPS break detection,
        `doubleMassSegments`; each break set against the simulated outflow,
        with a seasonal hint);
      - dry-season low-flow duration curves overlaid for gauge, logger and
        each model (the latest run of each other runoff model), warning when
        the simulated Q90 is more than a factor of 2 from the observed.

      For the hydrologist: confirm the dry-season rule (six months of lowest
      mean flow), the 10 % / 1 % tolerance, the fallback-year rule and its
      10-point warning, the seasonal hint's 10-point margin and the factor of
      2 on Q90 (every value and its reasoning is in model.md §2.10d).
      Still open, each with its trigger:
      - [x] **Checks on a gauge node inside the network.** Done 2026-09-27
            (issue #64), engine 1.4.0, migration 084 (may need renumbering
            at merge): a flow record can be attached to a gauge above the
            outlet (`time_series.site_node_id`, the Data page's site select),
            and checks 1 and 4 run at each such gauge against the simulated
            flow there, per site in `plausibility.gauges`, the Runs panel,
            the summary CSV and the warnings
            ([model.md §2.10d](./model.md#210d-hydrologist-plausibility-checks-engine--0250-issue-4-phase-6),
            [data-model.md](./data-model.md#gauge-records-084_gauge_recordssql)).
            A series revision keeps the site too (2026-09-27, migration 085):
            a deleted gauge record restored from its revision is back at its
            gauge, and a restore whose gauge has left the model is refused
            rather than put at the outlet
            ([data-model.md](./data-model.md#gauge-records-084_gauge_recordssql)).
      - [x] **The checks in the run comparison.** Done 2026-09-27 (issue
            #64): Compare's *Plausibility checks* panel gives, per site (the
            outlet and each gauge), both runs' failing years with those newly
            failing and now passing, and the Q90 ratio with pass or fail,
            then the rain-source split and the double-mass breaks
            ([run-comparison.md](./run-comparison.md#plausibility-checks)).
- [x] **Phase 10 of issue #4: remove legacy** (issue #16). Done 2026-09-26,
      engine 1.0.0, ahead of its 2026-11-30 deadline; the operator waived the
      hydrologist-review trigger ([plan.md](./plan.md) Decisions,
      [model.md §2.4](./model.md#24-natural-flow-from-rain-flow-data)).
- [x] **Phase 7 of issue #4 (IHACRES)** only if the hydrologist asks for it. Asked in issue #90 (2026-09-28). **Provisional decision 2026-10-01: not built.** GR6J (CR-10) is the planned structural alternative for low flows and the climatology benchmark already tests GR4J's skill; reopen if the client's hydrologist asks ([calibration-research.md § Provisional decisions](./calibration-research.md#provisional-decisions-on-the-hydrologists-questions-2026-10-01)).
- [x] **Persona tooling** (2026-09-24): `tsx` is an engine dev dependency
      (same pin as the backend), so `pnpm -C packages/engine exec tsx` works.

## Calibration research (2026-09-24)

The review in [calibration-research.md](./calibration-research.md) turned into
34 recommendations (CR-1 … CR-34), with priorities and effort. Open items, in
the suggested order (the IDs carry the detail):

- [x] **Cheap first:** CR-3 KGE(Q)+KGE(1/Q) objective, CR-34
      record-representativeness note. CR-2 multi-start DDS (engine 0.13.0,
      model.md §2.10b) and CR-6 drop Moriasi words on daily scores
      (model.md §2.10) are done. **Done (engine 1.19.0, issue #65):** CR-3
      is the `kgeLowHigh` objective (mean of KGE′ on Q and on 1/(Q+ε),
      ε = Q̄/100), suggested for EWR decisions, default still KGE′; CR-34
      is `report.representativeness` (scored days and water years, each
      year's rain percentile and dry / near normal / wet class against the
      run's complete water years of rain, the mean against the long-term
      mean, and notes when the record can't test wet or dry years or has
      fewer than 5), shown in Fit automatically (model.md §2.10b).
- [x] **Data layer:** CR-18 per-day quality flags → CR-19 flag-aware
      objective → CR-20 flagged zero-rain runs become missing so corrected
      CHIRPS fills them (closes the gap behind issue #2) → CR-22 data-quality
      panel. CR-20 went first (built 2026-09-24, engine 0.15.0; see
      "Zero-rain runs treated as missing" above). Its per-day infill flag is
      the rain slice that CR-18 then generalises. **Done (engine 1.22.0,
      issue #66, model.md §2.10h):** CR-18 flags each day (`calibrate/dayFlags.ts`:
      in range, above / below the gauged range entered per record, suspect by
      the Data checks, infilled, missing; human use defined, not derived; rain
      observed / infilled / missing), CR-19 censors days above the highest
      gauging and leaves below-rating, suspect and infilled days out of the
      fit by default, with the fit on all days beside it and the settings in
      the fit record, and CR-22 is the Fit panel's data-quality panel. The
      recession segments (CR-13) leave flagged days out. **Infilled hook:
      done (engine 1.23.0, issue #66, model.md §2.10i):** `observedInfillMask`
      reads the gap fill's per-day code, so filled flow days are flagged
      *infilled* in the fit, the panel and the recession mask, and
      `qualityFlags.infilled` is the one control for scoring them (the run's
      statistics, the EWR test and the plausibility checks follow it). The
      defaults are open questions on issue #66.
- [x] **Show the per-day flow flags on the hydrograph (CR-18 follow-on).**
      **Done (engine 1.48.0, model.md §2.10h):** a run stores the scored
      record's classes as `observed_flow_quality` (`FLOW_QUALITY_COLUMN`,
      codes as `FLOW_DAY_FLAGS`, only when a day is flagged), beside the
      scored `observed_flow`, so at the calibration site's node when the run
      scores a gauge inside the network; the fit and the column read one
      function (`recordFlowFlags`), `verify/columns.ts`
      `OBSERVED_FLOW_COLUMNS` describes it for the summary CSV's column
      guide, and the self-checks hold it to its record (`checkFlowQuality`).
      The Runs hydrograph (and the calibration site's) draws each flagged
      class as a strip along the foot of the plot with a key in words naming
      its days and what Fit automatically does with them under the run's
      settings; the Data tab's flow chart shows the same classes under the
      current settings; the daily CSV carries the column. The same change
      fixed the self-check failing every run with a gap-filled record
      (`observed_flow_filled` was not allowed blank days). The flags exist per day in the engine (`flowDayFlags`) and drive the
      fit and its panel, but a run doesn't store them, so the hydrograph and
      the Data tab can't shade the days above the gauged range or those the
      fit left out. Durable fix: a run column (`observed_flow_quality`,
      codes as `FLOW_DAY_FLAGS`, added only when a day is flagged, like
      `rain_catchment_missing`) registered in `verify/columns.ts`, shaded on
      the hydrograph with a legend. Trigger: the hydrologist asks to see
      which days were flagged, or gap filling of observed flow lands and its
      infilled days need showing.
- [x] **Fit-settings sweep (headless).** **Done (2026-09-28, issue #65):**
      `pnpm fit-sweep <project.json> --grid <grid.json>`
      (`backend/scripts/fit-sweep.ts`, model.md §2.10b) fits every cell of
      pan preset × bounds × objective × named exclusion set × WR2012 band,
      with validation, into one Markdown table (and `--json` for CR-1), the
      engine version, seed, starts and budget in the header, ranking
      nothing; at most 24 cells unless `--max-cells`. It also fixed
      `pnpm pan-sensitivity` not finding root-relative paths. The free / typical-bounds / band /
      both comparison (above, under "Make the logger fit identifiable") was
      built by hand, and every further "what if we fit it this way" repeats
      that. Generalise `backend/scripts/pan-sensitivity.ts` into a script
      that takes a `project.json` and a grid of fit settings (pan preset ×
      bounds × objective × named exclusion sets × WR2012 band on/off),
      runs `calibrate()` with validation for each cell, and writes one
      Markdown table: fitted parameters, in-sample and validation scores,
      MAR and EWR days not met, with seed and engine version in the header.
      It fits every cell and ranks nothing, so the choice stays the
      hydrologist's and is recorded with a reason, as exclusions are. No DB
      or UI; client output stays in the gitignored `data/`. This is not
      CR-21, which perturbs the inputs of one fit rather than comparing fits.
      CR-1 below can then reuse its batch and report code. Do it
      before CR-1, or as soon as the hydrologist asks for another
      side-by-side of fits.
- [x] **Ensemble and reporting:** ~~CR-1 behavioural ensemble with the EWR
      range~~ (done as Phase 9, engine 0.26.0: a few hundred Latin-hypercube
      sets in one worker, not 10–20k across several; more workers are the
      scaling step if the hydrologist wants larger samples) → ~~CR-5
      bootstrap CIs and benchmarks~~ → ~~CR-21 sensitivity runs and "not
      determinable"~~ → ~~CR-28 WR2012 five-statistic table~~ → ~~CR-29
      compliance as %time, %volume, FDC overlays and %nMAR~~. **Done
      (engine 1.19.0, issue #65):**
      - CR-5 (`calibrate/bootstrap.ts`): 90 % water-year block-bootstrap
        intervals on KGE′, NSE and `kgeLowHigh` (1 000 resamples, fixed
        seed, none under 3 water years of ≥ 30 days), and mean-flow and
        ±7-day day-of-year climatology benchmarks on every scored period,
        shown in Fit automatically (model.md §2.10b).
      - CR-21 (`uncertainty/sensitivity.ts`, model.md §2.10g): one factor
        at a time (rain ×0.9/1.1, pan coefficient and dam lake-evaporation
        factor ±15 %, abstraction ×0.7/1.3, dams empty/full), EWR
        compliance per site as central + low–high with a "not determinable
        with current data" verdict and a tornado on River & reserve. Not
        stored: a live diagnostic like `pnpm pan-sensitivity`; a stored,
        server-checked version would need a table like `run_uncertainty`.
        Joint (not one-at-a-time) extremes and era-specific rain ranges are
        not modelled. The ranges and the 0.8 threshold are defaults for the
        hydrologist (issue #90).
      - CR-28 (`reference/wr2012Fit.ts`, model.md §2.10): the five
        statistics on complete water years of monthly flows beside KGE′/NSE
        in the fit results, a run's calibration panel and the summary CSV.
        The bands (4/4/6/6/8 %) and the seasonal-index definition are
        labelled indicative until checked in WRC TT 689/690 (issue #90).
      - CR-29 (model.md §2.9c): % of time and of volume not met per month
        from daily data beside the monthly verdict, monthly FDC overlays
        of natural, present-day and (on the compare page) scenario flow on
        the EWR curve, and the EWR as %nMAR.
- [x] **Automated calibration with pre-declared rules.** *Built in engine
      1.25.0 (issue #153, model.md §2.10j): `settings.calibrationRules`, run
      by the server one fit per job (steps 1–3), the ensemble around an
      applied fit computed by the server (step 4), and new data re-running
      the rules (step 5, `after.onNewData`; it applies a fit only while the
      rules are signed off). Open elsewhere: the hydrologist's sign-off of the
      draft defaults, and whether only a named role may sign off (#90).* Today every pass
      of the calibrate → review → adjust → refit loop needs a person, because
      the choices (exclusions, forcing, which fit to keep) are made after the
      scores are seen. Automating those choices by chasing the score would
      overfit and be easy to game. The durable fix is a **rule set** stored
      with the project and fixed before any result is seen, so the whole
      loop can run unattended:
      1. Exclusions come from the per-day quality flags (CR-18/19) by rule
         (e.g. a water year with more than 20 % flagged days), each with a
         machine reason naming the rule.
      2. Forcing comes from the rule set, or each option becomes a sweep
         case (the fit-settings sweep above).
      3. The sweep fits every case; the rule set picks one by a **validation**
         score (e.g. best dry → wet KGE′), never in-sample, among the fits
         that pass stated filters (MAR inside the WR2012 band, parameters in
         Perrin's typical range).
      4. CR-1 builds the ensemble around the kept fit and reports the EWR
         range.
      5. New observed or rain data triggers a rerun (needs the Background
         jobs item in [planned-work.md](./planned-work.md)); the fit record's
         stale checks already say when one is due. *(Built: `after.onNewData`.)*

      The rule set, seed and engine version go in the fit record, so a run
      is reproducible and an assessor can challenge the rules rather than
      the result. A rule-set change is versioned and shows in run
      comparison, like any other settings change. Facts that aren't in the
      data (which gauge is on the modelled river, the highest trusted
      gauging, known gauge breaks) stay per-catchment metadata that a
      person enters once. **Depends on:** the sweep → CR-18/19 → CR-1 →
      Background jobs. **Needs the hydrologist to sign off** the default
      rules (flag thresholds, selection score, filters) before any automated
      fit is used as evidence; the question is in issue #90. Trigger: once
      the sweep (done 2026-09-28) and CR-18 (issue #66) have landed. Both
      have (CR-18/19 in engine 1.22.0): the rule set can now read
      `dayQuality` and the per-day flags; it still waits on the hydrologist
      signing off the default rules. **Provisional decision 2026-10-01:** the
      default rules are adopted as drafted, but `signedOff` stays false, so a
      fit they pick is still not evidence until the hydrologist signs them
      ([calibration-research.md § Provisional decisions](./calibration-research.md#provisional-decisions-on-the-hydrologists-questions-2026-10-01)).
- [x] **Recession:** CR-13 diagnostics (−dQ/dt vs Q; the imported table
      to overlay went with the legacy model in engine 1.0.0). CR-14 is
      dropped: engine 1.0.0 removed the legacy model (issue #16). **Done
      (engine 1.19.0, issue #65):** TOSSH-default recession segments with a
      1 mm/day rain rule, −dQ/dt against Q (ETS) for the observed record and
      GR4J's simulated outflow on the same days, power-law fits compared at
      the median flow (indicative warnings with 8 or more segments, "Not
      judged" below), in the Plausibility checks panel and the summary CSV
      (model.md §2.10d). CR-18's flags joined its day mask in engine 1.22.0.
- [x] **Run comparison: the recession diagnostics (engine 1.19.0) and the
      validation signatures (engine 1.55.0, CR-16) aren't set side by side.**
      *Done 2026-09-30 (display only, no engine version): `RunComparison.plausibility`
      gains `recession` and `signatures`, each run's stored numbers with pass
      or fail, a change only between runs that scored the same record, and a
      note on a run without them
      ([run-comparison.md](./run-comparison.md#plausibility-checks)).*
      The Compare page shows neither: `packages/engine/src/plausibility/compare.ts`
      compares checks 1–4 only
      ([run-comparison.md](./run-comparison.md#plausibility-checks)), so a
      before-and-after refit can't show a recession rate or a BFI moving.
      Durable fix: add rows to `RunComparison.plausibility` for the recession
      rate ratio and b difference, each signature's difference or bias and the
      held-out skill, as each run stored them (nothing recomputed), with their
      pass or fail. Trigger: the next change to the Compare page's plausibility
      table, or a hydrologist asking to compare refits.
- [x] **Hydrologist questions** from the review: the EWR form the CMA expects (CR-30), the logger's highest gauging and
      rating (CR-18), the defensible abstraction estimate and range (CR-21,
      CR-32), and which MAR estimate to trust (CR-7). CR-18 is
      already plan.md hydrologist Q2. **Moved (2026-09-28):** all of them,
      with the defaults issue #65 built on (CR-5, CR-13, CR-21, CR-28,
      CR-34, the dry → wet ranking), are in issue #90.
- [ ] **The recession fit's R² weighting overshoots when every segment is
      noisy** (2026-12-26, an observation from
      `recession/analysis.noise.test.ts`, not a bug). With 4 % log-normal
      noise on all eight 30-day segments (k = 0.05), the weighted fit's
      rate at Q = 10 m³/s ranged 0.0487–0.0547 over seeds 1–8 (up to
      +9 %), the unweighted 0.0426–0.0454 (−9 to −15 %). The committed
      test uses noise on half the segments (weighted within 6 %). This is
      TOSSH's method as documented; put it to the hydrologist if CR-15
      (the fit's uncertainty) is taken up.
- [ ] **The strict-fall rule drops most of a slow recession at ordinary
      gauge noise** (2026-12-26, an observation from
      `recession/segments.noise.test.ts`, not a bug: the code does what
      model.md §2.10d says, with TOSSH's defaults). A step counts only when
      Q(t) < Q(t − 1) (eps = 0), so a rise of any size, or a repeated value,
      ends a run, and a run needs 6 falling steps to be kept. On a synthetic
      record (12 storms, each followed by 30 rain-free days on a known
      curve, every day's flow multiplied by log-normal noise σ; means of
      seeds 1–8, ETS, default settings) the detection keeps 100 %, 92 % and
      41 % of the recession days of a 5 %/day recession at σ = 1, 2 and 4 %,
      and the fitted rate stays within about 5 % of the true one
      (0.947–1.031 at 4 %). Of a 2 %/day recession (a daily constant of
      0.98, the usual one for baseflow) it keeps 81 %, 22 % and 4 %: at 2 %
      noise the fitted rate ÷ true ranges 0.844–1.102 and two seeds of eight
      fall under the 8 segments the check needs (`RECESSION_MIN_SEGMENTS`);
      at 4 % the check is *Not judged* in every seed (no fit at all in 3 of
      8), from 12 storms with a month of dry weather each. A power law with
      b = 2 keeps 68 % and 36 % at 2 and 4 %. The share of rising steps
      follows Φ(−K ÷ (σ√2)), K the day's fractional fall, so what matters is
      the noise against one day's fall, and the days lost are the slow
      low-flow ends. Resolution has the same effect without noise: a small
      stream (peaks 0.02–1 m³/s) recorded at 0.001 m³/s keeps 83 % of a
      clean 5 %/day recession's days and 74 % of a 2 %/day one's, because a
      repeated value ends a run (with 2 % noise on top, 64 % and 12 %);
      `epsM3s` of half a resolution step gives every clean recession back
      whole (tested). `epsM3s` is absolute, in m³/s, so it suits resolution
      steps and not proportional noise (a value that tolerates 2 % at 2 m³/s
      is 0.04 % at 100 m³/s), and it is not a project setting
      (`RECESSION_DEFAULTS` only). Not measured: a real record's day-to-day
      scatter; the 1–4 % is an assumption. **Durable fix to consider** (the
      hydrologist's decision, then an engine change with an `ENGINE_VERSION`
      bump; nothing was built or tried): a default tolerance tied to the
      record, e.g. eps = max(half the record's resolution step, a small
      fraction of Q), or picking segments on a lightly smoothed series with
      the fit still on the raw flows (calibration-research.md CR-13, CR-15:
      Gnann et al. 2021, Rupp & Selker 2006, Roques et al. 2017, Stoelzle et
      al. 2013). The more rises are let in, the more noise-flattened days
      the fit reads, which read the recession slow. A shorter minimum length
      would not help (the strict fall, not the length, ends the runs), nor
      would TOSSH's Lyne–Hollick start (it moves where a segment starts).
      **Trigger:** before the recession check's provisional limits are
      confirmed (model.md §2.10d, "Provisional decision 2026-10-01"), or the
      first client record with a slow dry-season recession that reports *Not
      judged* or very few segments. A quick check on such a record: count
      the days the strict rule keeps against the rain-free days with flow
      recorded. Put to the hydrologist with the round's questions.
- [ ] **The `BN` method reads noisy recessions slow: the hydrologist's
      decision** (2026-12-26, confirmed; pinned as present behaviour, not as
      approval, by `recession/analysis.bn.noise.test.ts`, and said in
      model.md §2.10d). The code does what §2.10d and TOSSH's `util_dQdt.m`
      say. `ETS` is the default and the only method a run uses, so no result
      is affected. Fitted rate ÷ true at 10 m³/s on the same detected
      segments, mean (range) of seeds 1–8, 12 storms of 30 dry days:

      | Recession | Noise | `BN` | `ETS` |
      | --- | --- | --- | --- |
      | any of the three | 0 % | 1.00 | 1.00 |
      | 5 %/day | 1 % | 0.95 (0.95–0.96) | 0.99 (0.99–0.99) |
      | 5 %/day | 2 % | 0.86 (0.81–0.89) | 0.98 (0.96–0.99) |
      | 5 %/day | 4 % | 0.77 (0.66–0.84) | 0.98 (0.95–1.03) |
      | 2 %/day | 1 % | 0.80 (0.76–0.83) | 0.97 (0.96–0.99) |
      | 2 %/day | 2 % | 0.78 (0.58–0.96) | 0.99 (0.84–1.10) |
      | 2 %/day | 4 % | no use: 3 seeds of 8 give no fit | the same |
      | power law, b = 2 | 1 % | 0.99 (0.98–1.02), b 2.11 | 1.00 (0.99–1.00) |
      | power law, b = 2 | 2 % | 0.93 (0.91–0.95), b 2.13 | 0.99 (0.97–1.00) |
      | power law, b = 2 | 4 % | 0.88 (0.79–0.98), b 2.04 | 0.99 (0.96–1.04) |

      **Why** (each step tested by changing one factor): the fit averages
      log(−dQ/dt), and noise in a one-day fall pulls the mean of the logs
      below the log of the mean, by about (σ ÷ K)², σ the noise and K one
      day's fractional fall. Averaging the same rates without logs removes
      it; the same σ ÷ K gives the same bias at 2 and 5 %/day; a two-day
      step cuts it to about a quarter. It is not regression dilution: the
      true Q on the x axis changes nothing. Dropping the rising steps pushes
      the other way (fast), but the strict-fall rule removes most of that.
      `ETS` does better mainly because its window spans at least two days,
      not because of its R² weights (weight 1 gives 0.973 against 0.977 at
      5 %/day and 2 % noise). `backwards` has the same bias. The options are
      with the hydrologist's questions (#953). **Trigger:** before
      `dQdtMethod` becomes a user setting, or `BN` is used in a report.
- [ ] **Later (P2/P3):** CR-7 regional filters, CR-8 trade-off view, CR-9
      proxy basin (issue #4 item 3), CR-10 GR6J, CR-15 fitted recession with
      uncertainty (CR-16's BFI, low-flow FDC slope and held-out recessions
      are built, engine 1.55.0), CR-24 alternative
      ratings, CR-25 human-use flag, CR-30 assurance-table EWR, CR-31 licence
      scenario report, CR-32 dam and abstraction assumptions, CR-33 seasonal
      reporting.

## Calibration zones (issue #555)

Round 3 of the 2026-10-28 rounds (draft PR #644, engine 1.106.0) built
`settings.calibrationZones` and migration 270, the zones in the run (Per unit
only), the stepwise fit upstream first, the API's checks, the verify
cross-check and Settings' *Calibrate at several gauges* table with the fit
card's steps ([model.md §2.10n](./model.md), ui.md § Settings & calibration).
Round 4 (`feat/r4-zonesview`) built the rest of the screens:

- ✅ **Zones on the Network tab and the Map**: *Colour hydrological units by →
  Calibration zone* and *Colour areas by → Calibration zone* (`measure=zone`),
  each with a legend, from the settings by the engine's rule (ui.md §
  Network, maps.md § Calibration zones on the map).
- ✅ **Calibration statistics per ticked site in a run**
  (`summary.calibrationZones`), each in or out of sample by its own zone's
  fit, in the Calibration page's and the report's *Calibration zones* table.
- ✅ **The report and the evidence pack** list every zone's parameters, fit
  record and scores (report format `evidence-22`, evidence-pack.md §
  Calibration zones; a zone above the site with no stored fit is flagged).
- ✅ **A per-zone run comparison**: one input-diff line per zone and a
  statistics table per zone gauge (run-comparison.md).

Still open:

- **Automated calibration and the uncertainty ensemble per zone.**
  `calibrate/auto.ts` and `uncertainty/ensemble.ts` still fit or perturb the
  site's zone's parameters alone (the zones above it stay at their stored
  parameters). Durable fix: run the rules' cases stepwise, and perturb each
  zone's parameters by its own fit's spread. Trigger: before a zoned project
  signs off calibration rules or cites an ensemble.
- **Errata keyed on a zone's fit engine outside the evidence report.** The
  evidence report (`evidence-22`) passes every zone fit's engine version to
  `errataFor`, but the run's validation statement
  (`liability/validation.ts`), its sign-off statements
  (`liability/signoff.ts`) and the runs' *May be affected* status
  (`backend/src/errata/runs.ts`, `runs/read.ts`, `evidence/packs.ts`,
  `share/links.ts`, `signoffs/routes.ts`) read only
  `inputs->'settings'->'fitRecord'->>'engineVersion'`, the site's fit. So an
  erratum keyed on a zone fit's engine is in the pack's errata but not on the
  same run's statement. Durable fix: carry `fitEngineVersions` (the site's
  and each ticked zone's `fitRecord.engineVersion`, read from the settings
  snapshot with a `jsonb_array_elements` over `calibrationZones`) through
  those queries and let `errataFor` take a list. Trigger: the first erratum
  keyed on a fit's engine (`keyedOn: fit`) published while a project has a
  fitted zone, or with the automated-calibration-per-zone work below,
  whichever comes first.
- **A zone step's score and the EWR shares.** While a zone above the site is
  fitted, the units below it run on their pre-fit parameters, and the natural
  MAR shares follow every unit's runoff, so a step's score can differ from a
  run on the applied result wherever something above the gauge reads the
  shares (model.md §2.10n). Durable fix if it matters in practice: pin the
  shares to the start parameters' for the whole stepwise fit, or iterate the
  steps once more. Trigger: a client catchment with an EWR charge above a
  ticked gauge.

### Calibration locations (issue #659)

Issue #659 made every gauge with a record, and the outlet, a calibration
location of its own (engine 1.110.0, model.md §2.10n; CZ1 now reads "the
headline location's group", engine-audit.md CZ1/CZ2). Slice D built:

- ✅ **Parameters from** (option 2, "similar units"):
  `calibration/UnitParamsTable.svelte` with the engine's own resolution and
  the fit plan's live refusal (ui.md § Settings & calibration).
- ✅ **A borrowed unit on the Network and the Map**: its donor's colour,
  ringed on the Network, "borrowed from G" in its label, the key and the
  card; a rest unit "nearest upstream: G" (ui.md § Network, maps.md §
  Calibration zones on the map).
- ✅ **Results, the report and the evidence pack**: the locations table, the
  headline first, each unit's source named (`evidence-26`, each location's
  period and every unit's source; evidence-pack.md § Calibration zones).
- ✅ **The run comparison**: the outlet's tick, the headline, the rest rule
  and one line per unit's Parameters from; legacy snapshots read through the
  normaliser, so a migrated project compares as unchanged
  (run-comparison.md).
- ✅ **A scenario's calibration window, record and X1–X4** write into the
  headline location's row when it is a gauge (scenarios.md).

Still open:

- **The stepwise loop exists twice**: the engine's `calibrateStepwise` and the
  browser's `calibration/runner.ts` `startStepwiseFit`. Both take the order
  from `locationFitPlan`, so there is one order rule, but the loop itself
  (apply a step, fix its parameters, go on) is written twice. Durable fix: a
  step iterator in the engine that the worker drives. Trigger: the first bug
  that is in one loop and not the other, or a change to how a step's result
  carries into the next.
- **The Map draws no outline for a borrowed unit's area**: its donor's colour,
  with "Borrowed from G" on its own line in the key and in the card. The
  Network rings it. Durable fix: a dashed line layer in `mapStyle.ts` keyed on
  a `marker` property `overlayData` passes from `zoneFills`. Trigger: a
  hydrologist reading the map alone (the key closed) misses a borrowed unit.
- ✅ **The fit's refusal points at its rows** (2026-12-25). `locationFitPlan`
  throws a `FitPlanRefusal` (an `Error` with the same message) carrying which
  refusal it is, its locations and `unitIds`: on a borrowing cycle, for each
  location on it that waits for the next only because of borrowing, the
  units the next one borrows that drain to it (never none); for a location
  left with no unit, or none draining through it, the units of its own zone
  borrowed elsewhere. Parameters from marks those rows (the select
  `aria-invalid`, described by the refusal, with a line in words under it),
  the refusal counts them and a button in it opens the fold and focuses the
  first (`unitParams.ts` `unitParamsPlanRefusal`, `UnitParamsTable.svelte`).
  No model output changed, so no engine version bump. The button's focus
  move has no test (server-rendered component tests only).

## Verification

- ✅ **Engine audit** (engine 0.4.0, [engine-audit.md](./engine-audit.md)):
  - E1/E2: base flow on day 1, and negative recession.
  - R1: the model no longer rounds.
  - G1: gauge EWR shortfall.
  - C1: Pitman calibrates against natural flow (superseded: P1 removed Pitman
    in engine 0.10.0).
  - M1: importer month lists.
  - W1–W5: new warnings.
  - F8: order-dependent float noise in EWR shortfalls.
- ✅ **Invariant suite** (per-run checks in `packages/engine/src/verify/checks.ts`,
  re-run checks in `packages/engine/src/testing/invariants.ts`) runs on
  random networks, the three example catchments and the client catchment (when `data/`
  is present). Soaked over seeds 1–20000 before engine 0.12.0 (see the soak item
  below). Described in model.md §6 Verification.
- ✅ **Self-checks on every saved run** (engine 0.12.0): `runModelChecked`
  stores `summary.verification` and `summary.waterBalance`; farms record the
  working columns K–P, S, T and the balance check V; the farm daily CSV is in
  FarmTemplate letter order; the results have a Self-checks panel with a
  water balance per water year and "Trace a day" (model.md § Verification,
  ui.md § Self-checks).
- [x] **A farm's assurance of supply carried another farm's figures**
      (issue #192, [engine-audit.md V1](./engine-audit.md#findings), engine
      1.34.0): a V8 miscompile of `nodeReliability`'s day loop (Maglev OSR
      code re-entered on later calls). Worked around by moving the loop into
      `tallyWindow`, which takes the series as parameters (bit-identical;
      0 of 88 stressed runs failed, against 34 of 64 before). It is guarded
      on every saved run by the `assurance` self-check, and in the opt-in
      stress test `backend/src/model/assurance-jit.perf.test.ts`
      (`pnpm test:backend:perf`).
- [x] **A transfer rule that moves nothing relaxed its siblings' reserve**
      (found reviewing #73; [engine-audit.md N6](./engine-audit.md#findings),
      erratum ER-11, engine 1.36.0): rules of one priority from one dam shared
      the free water above the *lowest* reserve among them, so a rate-0 or
      lower-reserve rule let the others take the dam below their own reserves
      (two 50 % rules from a full 1 000 m³ dam moved 800 m³ with a 0 % rate-0
      rule beside them, 500 m³ without it). Each rule now draws only above its
      own reserve (the water is shared band by band between reserves, model.md
      §2.6), a rule with no rate this month is not active, and
      `checkTransferLimits` checks the reserve per rule on every saved run.
      Tests: `run.test.ts` › "rules of one priority from one dam keep each
      rule's own reserve", `run.invariants.test.ts` › "engine 1.36.0: several
      rules from one dam …". The open entry PR #237 carries for this is closed
      by it.
- [ ] **Report the V8 miscompile upstream** (issue #192; tracked in #232). The report is
      drafted in [upstream/v8-maglev-osr.md](./upstream/v8-maglev-osr.md), and
      `pnpm test:backend:v8-osr` stresses the pre-fix loop (`47e1ddb1^`) on any
      Node binary. On x64 the stress has not reproduced it on Node 22, 24 or 25,
      though x64 is where it first showed in CI, and a 150-line harness of the
      loop never failed. What is left: re-check the flag table on arm64 (an
      Apple Silicon Mac) with the commands in that file, and the operator files
      it at crbug.com/v8 after the checklist there. The durable fix is V8's;
      `tallyWindow` stays either way. Trigger: before the next Node major bump,
      and again after it, run `pnpm test:backend:perf` alone and
      `pnpm test:backend:v8-osr` (on arm64, where it reproduces), to learn
      whether the new V8 still has the bug. If the fault turns up in a saved
      run's `assurance` check on a new Node version, that is this bug in
      another place: look for another long per-node loop read through an
      object argument.
- [ ] **Find the V8 change behind the unit EWR summary fault, and sweep the
      other builders of its shape** (issue #973,
      [engine-audit.md V2](./engine-audit.md#findings), ER-47). Narrowed on
      2026-12-25: V8's Maglev code entered by on-stack replacement in the day
      loop, compiled in the background, with lazy feedback allocation; row
      `a`'s floats change at the moment row `b`'s object literal is built;
      Node 24.15.0 and 24.22.3 fail under `--stress-compaction` (about 30
      runs in 100 with `--single-threaded-gc` added), Node 26.15.1 did not,
      and no run without `--stress-compaction` has failed (0 of 720).
      `unitEwrOver` stays, and the drought restriction summary's rows now
      use `restrictedCutOver` the same way. What is left:
      (1) the upstream match: confirmed on 2026-12-26. The fault is V8
      issue 547819997 (Maglev deopt frames shared one HeapNumber; fixed by
      V8 commit `7d5eb1df2a72`, in Node 24.23.0 and 26.12.0): 0 wrong runs
      of 480 on Node 24.23.0 and on 24.24.0, against 52 of 240 on 24.22.3,
      linux/x64
      ([upstream/v8-maglev-deopt-heapnumber.md § Confirmed](./upstream/v8-maglev-deopt-heapnumber.md#confirmed-2026-12-26)
      has the details). What is still owed there is in the next entry:
      which Node 24 patch the Lambdas run, and a run on arm64. The Node
      issue for the same bug failed with no stress flag on arm64, which is
      what production runs on; nothing here has been run on arm64;
      (2) the sweep's remainder. The engine was swept on 2026-12-25 and
      again on 2026-12-26
      ([engine-audit.md § Day loops and kept objects](./engine-audit.md#day-loops-and-kept-objects-v2-issue-973):
      the criterion, `node scripts/engine/day-loop-scan.cjs`, and
      the builders now of the `unitEwrOver` form). After the third sweep,
      later on 2026-12-26, the thirteen places that were left on
      2026-12-25 and `capYears` are all reshaped, every figure the same to
      the bit, and nothing a run, a page or a report calls is left of the
      exposed shape; what is, and what holds the figures still, is in the
      two entries after the next one. The second sweep's old
      shapes were never run under the compaction stress, so nothing says
      whether any of them could fail. The stress test has a third
      catchment since 2026-12-26 (a flow record, a WR2012 reference, a
      forecast run), so the calibration statistics, the WR2012 report and
      the forecast summary are stressed too. Still no lint for the rule
      (the section says why);
      (3) stress cover for the calibration statistics, the WR2012 report
      and the forecast summary: done 2026-12-26, by the stress test's
      third catchment (in (2));
      (4) whether a one-unit run, or a row kept from an earlier run in a
      long-lived process, can be overwritten by a later run.
      Trigger: before the next release that changes a summary builder, and
      on every Node version bump run `pnpm test:backend:perf` alone.
- [ ] **Read which Node 24 patch the production Lambdas run, and decide
      whether an old one should page** (issue #973,
      [upstream/v8-maglev-deopt-heapnumber.md](./upstream/v8-maglev-deopt-heapnumber.md)).
      The V8 fault behind engine-audit.md V2 was confirmed on 2026-12-26 as
      the one Node 24.23.0 fixes (0 wrong runs of 480 on 24.23.0 and on
      24.24.0, against 52 of 240 on 24.22.3), and the repo's own Node is
      held there (`scripts/guards/check_node_floor.mjs`). The zip Lambdas'
      managed `nodejs24.x` runtime cannot be pinned, and its patch was not
      read: the AWS session had expired and nothing logged the version.
      *What is owed:* after the next backend release, read the
      `node_version` line the API, worker and assistant Lambdas now log at
      each cold start
      ([deployment.md § The Lambdas' Node version](./deployment.md#the-lambdas-node-version))
      and note the release on issue #973. *Durable fix if it ever reads
      `hasFix: false`:* a metric filter and alarm on that line
      (`infra/alarms.tf`), so a runtime without the fix is seen without
      anyone looking; not built, since a line that has never been read
      does not justify an alarm yet. *Also open:* nothing was run on arm64,
      the Lambdas' architecture (the three commands under the upstream
      page's § Confirmed, on any arm64 Linux with Node 24.22.3 and 24.23.0
      or later); and `engineStrict` is not set, so pnpm only warns on a
      Node below the floor and the guard is what refuses it (setting it
      would also bind Dependabot's own Node, which was not checked).
- [x] **Three first-sweep builders have no bit pin** (2026-12-26, issue
      #973; this entry was "The committed bit pins cover a run's output
      only"). `classifyWaterYears`, `sharedDaysChange` and `heavyDayShare`
      were not among the builder cases of
      `packages/engine/src/outputBits.test.ts`. *Done later the same day:*
      each has a case, with hashes written on `main` at `d847c9b87` and the
      same on this code and on `d6b71ea83`, the engine before the first
      sweep. (The pins are linux/x64 only and are regenerated at an
      `ENGINE_VERSION` bump: [testing.md](./testing.md), "A run's output,
      pinned to the bit".)
- [x] **The forecast summary's and `windowSummary`'s pins do not compare
      with the code before their reshape** (2026-12-26, issue #973). *Done
      later the same day:* the builder cases were run on `d6b71ea83`, and all
      15 that engine can run give the committed hashes, these two included
      (`replayLimitBound`'s two did not exist there). What reversing each
      sum does to each pin: engine-audit.md § Day loops and kept objects.
- [ ] **No run pin sees the order of `yearUseOver`'s `toDam` and `damDraw`
      sums** (2026-12-26, issue #973; `allocations/compare.ts`). Reversing
      either in a scratch copy moved no hash in any of the 20 run cases of
      `outputBits.test.ts`; reversing the modelled use moved 13 of the 16
      cases that call it. A run's summary returns neither sum: they reach it
      only through `modelled -= min(toDam, damDraw)`. `totalOver` moved none
      either, but it was probed only by swapping the order of the demand
      objects, which with two objects cannot change a sum. **Durable fix:** a
      case that calls `compareAllocations` itself, on a unit with a borehole
      that pumps into its dam and one measured at the intake, hashing the
      yearly rows; and three demand objects on a unit under a full
      allocation. **Trigger:** before either function is changed.
- [x] **`replayLimitBound` still has the exposed shape** (2026-12-26, issue
      #973). `allocations/limitBoundReplay.ts` carried a float
      (`maxDriftM3`) out of its day loop into a row it returns; only tests
      call it (`allocations/mode.test.ts`, `fuzz/capRunsOut.test.ts`). *Done
      later the same day:* its loop is now `replayOver` and its rows are
      built by `boundRows` from typed-array counts. It was pinned to the bit
      before the move
      (`packages/engine/fixtures/output-bits.builders.pins.json`) and gives
      the same hashes after.
- [x] **The water account's EWR rows are redone by a per-run check**
      (issue #192, engine 1.34.0): `checkSupplyAssurance` holds each
      site's required, met and days not met, per water year and over the
      run, to the site's own series: the pragmatic EWR (`ewr` at the
      outlet, `ewr_cumulative` at a gauge) or a rule-table site's
      `ewr_rule` (the pragmatic EWR on days without one), and
      `ewr_shortfall` or `ewr_charge_shortfall`. Its loop has V1's
      workaround (`ewrOver`).
- ✅ The engine rejects networks with more than one outflow node.
- [x] **Client catchment regression on real data:** done 2026-09-27: the
      workbook regression in `run.test.ts` passes against the re-extracted
      workbook on engine 1.2.0 (local only; the fixture is gitignored), and
      the self-checks passed on a real run on 2026-09-24. The original note:
      the suite had a commented
      deviation list but had never run against the real workbook. Re-extract
      it and run `pnpm test:engine`; a failure prints the actual difference
      next to its bound. Then load it (`pnpm seed:demo`; a large workbook can
      exhaust a laptop's memory, so cap it: on Linux run it under
      `systemd-run --user --scope -p MemoryMax=4G`; macOS has no per-process
      cap, so close other heavy apps and watch Memory Pressure in Activity
      Monitor, stopping it with Ctrl-C if it turns red), make a run, and confirm in the Self-checks panel
      that every check passes, every residual is float noise, and the yearly
      water balance is physically sensible (runoff coefficient, consumptive
      use against demand, storage change). This is the first time the
      self-checks would see real data; nothing else tells us as much for as
      little. Record findings here without client numbers (public repo).
      **Partly done 2026-09-24** (engine 0.13.0, local dev DB): a fresh run of
      the client catchment passed every self-check, every yearly residual
      was float noise, and sampled farm-days recomputed independently from
      the Network, Crops and Settings inputs agreed with the model to float
      precision. A water year with missing catchment rain recorded as 0
      (issue #2) would show an implausible runoff coefficient, which the
      run's data checks already flag. That is an input question for the
      hydrologist, not a
      calculation error. Still open: the regression suite against the
      re-extracted workbook.
- [x] **`verify/` (Python cross-check):** it transcribed the workbook's
      formulas, which the engine no longer follows. **Decided (operator,
      2026-09-30): rebuild, not delete** (roadmap D4 / WP-1.6 option (b)).
      **Done, phase 1:** `verify/` is now an independent cross-check of the
      audited engine ([verify/README.md](../verify/README.md), model.md §6
      Verification): a stdlib Python model of the core daily chain written
      only from the docs, run beside `runModel` on the example catchments,
      eight probes and random networks from its own seeded generator, every
      daily series compared to float noise, with a 24-mutant self-test
      (`pnpm test:verify`, CI job `verify`, 200 random networks). On engine
      1.36.0 the examples, the probes and 750 random networks agree on every
      column (largest difference 9e-9 m³/day); no engine departure from its
      documentation. Six points the docs left open were settled from
      `runModel`'s outputs and written into model.md (§2.4a no catchment
      area, `uh_store`; §2.4b a negative reading; §2.4d the accumulation run
      test's window; §2.6 the order of the room and band sharing, and the
      room from yesterday's storage; §2.10a the median of an even count). The
      workbook formula dumper moved to `scripts/wbt-import/dumpwb.py`.
- [x] **`verify/` phase 2a** (tracking issue #259; engine 1.53.0, no engine
      change): boreholes and stream depletion (§2.7d), allocations, the
      licence cap and full-allocation runs with the summary's `capReached`,
      `limitBound` and `scaled` rows (§2.12a), demand factors (§2.3 item 4a),
      demand objects and the basic-needs floor (§2.7f), river off-takes and
      canal seepage (§2.6a), other water users (§2.7c), supply rules and the
      river pump (§2.7e), dam survey curves and releases (§2.7a), hands-off
      flows and River to dam by month (§2.7h), each written from its model.md
      section, in about a third of the random networks and most of a new set
      of dense ones, with 35 more mutants (59 in all) and three coverage
      probes. The examples, the probes and 1 600 random and dense networks
      agree apart from the float-noise item below (fixed in engine 1.57.0);
      two points §2.12a left
      open were settled from `runModel` (a later water year a forecast tail
      runs into is its own part year; a no-demand year's `scaled` row) and
      written into model.md. CI's `verify` job runs 200 random and 200 dense
      networks.
- [x] **A float-noise demand switches on a dam-target borehole** (found by
      `verify/` phase 2a, 2026-09-30; engine 1.53.0; **fixed in engine
      1.57.0**, erratum ER-12). A primary or emergency dam-target borehole
      pumps "only while Dr > 0 (to within 10⁻¹² × D)" (model.md §2.7d), but
      the engine switched it on for a rounding residual and filled the dam by
      a day's room. Two ways in: the soil-water store left a crop requirement
      of 1.4 × 10⁻¹⁴ m³ on a day the effective rain covered it (e = 0.01, so
      D = 1.4 × 10⁻¹² m³), and the emergency borehole pumped 495 m³ into a
      495 m³ dam (verify random seed 1343, farm day 930); and off-take water
      that arrived one ulp short of the demand (980.5862268744551 vs
      980.5862268744552 m³) left a rest of 1.1 × 10⁻¹³ m³ that `groundwaterDay`
      was handed as the day's demand, so the switch judged it against itself,
      and the emergency borehole pumped 1 590 m³ (dense seed 86, day 46). The
      same noise demand made `limitBound` read two ways (198 vs 199 days in
      water year 2010, seed 145): the engine's test floors the deficit at
      10⁻⁹ m³, the doc didn't say so. **Fixed at the source:** rain within
      10⁻¹² of the need covers it (`coveredByRain`, model.md §2.3), so no
      noise requirement arises; the switch judges the rest against the day's
      full demand, off-take water used included (`groundwaterDay`'s `dayD`,
      §2.7d); §2.12a states `limitBound`'s floors. Pinned in `demand.test.ts`,
      `boreholes.test.ts` and `mode.test.ts`; `verify/diff.py`'s
      `KNOWN_CASES` allowance is gone. Off-take delivery itself can still
      arrive an ulp off the demand ((share ÷ (1 − loss)) × (1 − loss)); that
      is now harmless noise in `offtake_used` (≤ 10⁻¹² × D, below every
      threshold), so it stays.
- [x] **A no-demand year's `scaled` row reads two ways** (found by `verify/`
      phase 2a; engine 1.53.0; **fixed in engine 1.57.0**). Under a full
      allocation a year with no demand can't be scaled;
      `RunSummary.allocations.scaled` listed the volume registered over its
      run days (1 263 064 m³), except in the year a forecast tail starts in,
      where it listed k × demand = 0 (dense seed 14). Now every such year
      lists the volume registered over the days it would have been scaled on
      (its run days; the tail-start year's historical days), what it would
      have asked for (`fullAllocationFactors`, model.md §2.12a, probe
      `scaled-no-demand-tail-year`, `mode.test.ts`).
- [x] **`verify/` runoff from each unit's own rain** (part E of
      [#482](https://github.com/jaredhoward-dev/project-water-management/issues/482);
      engine 1.78.0, model.md §2.4h): the forcing rule's four rules and
      their day-by-day chains, the clamp, the CHIRPS MAP factor's complete
      years and MAP period, a GR4J per land unit and the summed natural flow,
      written from §2.4h, in about a third of the random networks and most
      dense ones, with three probes and 21 more mutants. No engine departure
      from the docs; two points §2.4h left open (a CHIRPS mean annual rain of
      0 mm; per-unit rain with no land unit) were settled from `runModel` and
      written into §2.4h.
- [ ] **`verify/` phase 2b: the rest of the model.** Phases 1 and 2a cover
      the daily chain and the optional inputs above; `verify/model.py`'s
      `unsupported()` names what they leave out and the harness refuses an
      input that uses it. To add, each from its model.md section, with
      random-generator coverage (dense networks too), a probe for anything
      the docs leave open and a mutant per rule
      ([verify/README.md § Phase 2b](../verify/README.md#phase-2b-not-covered-yet)).
      **Done (2026-11-01, engine 1.110.0):** the daily A-pan record
      (§2.3a), demand factors by part and dated demand factors (§2.3 item
      4a), land cover (§2.5a) and development during a run (§2.7g), each with
      generator coverage, probes and mutants, all agreeing with `runModel`;
      the points the docs left open were settled from its outputs and
      written into §2.3a, §2.5a and §2.7g (no engine change); drought
      restrictions are now refused by `unsupported()` instead of silently
      disagreeing ([verify/README.md § What phase 2b covers so far](../verify/README.md#what-phase-2b-covers-so-far)).
      **Done (2026-11-25):** drought restrictions (§2.7i, with a Priority
      user's fixed restriction % and a new dam's first filling; the
      scenario-only EWR trigger and snapshot resumes stay out), agreeing
      with `runModel`; the points the docs left open written into §2.7i.
      **Done (2026-12-25, engine 1.126.0):** CHIRPS fit ranges (§2.4b
      *Fit period and per-range factors*): one set of factors per listed
      range, the range's pooled factor then the fit over all the ranges
      together for a short month, years outside every range in no fit and
      filled from the nearer range; in 43 of 200 random networks and 105
      of 200 dense ones, with 23 probes and 21 mutants, agreeing with
      `runModel` (no engine change). The points the docs left open (how
      near a range is, the all-ranges factor when that fit is short too,
      the accumulation check reading the day's own range, and a run
      ignoring a range the API would refuse, the whole record when none is
      left) were settled from its outputs and written into §2.4b.
      `unsupported()` now refuses `settings.gapRain` (gap-filling products).
      **Done (2026-12-25), found by a wider sample (dense seed 3021,
      `generate.random_input(3021, True)`):** the summary's
      `allocations.limitBound` differed for one unit (water year 2001: 179
      volume-bound days in the Python, 32 in the engine; every daily column
      agreed). The engine departed from §2.12a, the Python read it rightly:
      the summary (`run.ts` `capYears`) summed the year's use again from the
      supplied and groundwater columns instead of reading the room the run
      applied, came 2.4 × 10⁻⁹ m³ short of the budget the run's own counter
      had used up exactly, and so read the 147 short days after it inside
      the months of use as "room not taken" (the run's own `allocations`
      self-check failed on it). Fixed in the engine: the summary reads the
      run's room and left columns (§2.12a now says so; pinned in
      `allocations/mode.test.ts` on that network, committed as
      `packages/engine/fixtures/limit-bound-summing-noise.input.json`). The
      daily series were always right. The seed is now a named regression
      case of the cross-check (`verify/diff.py` `REGRESSIONS`,
      `regress-dense-3021`), so CI's agreement sweep reaches it whatever
      seeds it takes; `model.py` is unchanged.
      **Follow-ups done (2026-12-25, same day):** (1) one tolerance for the
      bound days, ε = 10⁻⁹ of the year's registered volume (1 m³ at least),
      for "took all its room" as for "left against the limit": the first
      was 10⁻⁹ of the room, so a sliver of volume a few 10⁻⁹ m³ wide that
      the source couldn't take read as room not taken. The engine
      (`limitBoundKind`), the self-check (which calls it) and
      `verify/model.py` `note_limit` apply it, §2.12a states it. It can
      change `limitBound` on such a day, so it ships in engine 1.126.2 with
      the fix above (ER-48 names it); no committed fixture has one (`mode.test.ts` replays the old rule day
      by day on the cap fixtures, `allocations/limitBoundReplay.ts`).
      (2) The regression test pins both water years of the fixture (2002:
      71 days, 9 volume, 62 months; the old sum gave 63 and 1). (3) Why the
      engine's own soak never met it, though it runs `checkAllocations` on
      every seed: its volumes are drawn blind to the demand, so few caps
      run out mid-year, and the old re-summed use only left the run's
      counter by more than 10⁻⁹ m³ where a unit took water in two steps a
      day (river abstractions beside the dam side) from about 10⁵ m³ or
      more over months. `fuzz/capRunsOut.test.ts` now sizes a cap from each
      random network's own use (40 seeds, ~4 s, unit project): 144 sources
      run out and go short on 27 442 days, one of them with the old drift,
      and the self-check passes on all.
      **Done (2026-12-25):** rain-source periods with fixed factors
      (§2.4e): the alternative series × the calendar month's factor, its
      gaps to CHIRPS × the §2.4b factors then the forecast, the replaced
      days out of every fit and of the low-vs-CHIRPS years, zero runs and
      accumulation windows inside a period and the run window; in the
      generator, two probes and 12 mutants, agreeing with `runModel` (no
      engine change). Settled from its outputs and written into §2.4e: a
      negative value of the alternative series is a gap, and a flagged
      zero run is still set aside on its days after a period.
      `unsupported()` refuses the rest of §2.4e by name: fitted factors
      (`'fit'`), the named reanalysis fallback, the quantile map, a gauge
      in CHIRPS, a list the API would refuse, and periods beside the
      catchment's station, a station that is the catchment gauge, a
      gauge MAP (rule 2) or a reference gauge (§2.4h: both read a period's
      series days, which no case yet tells from the fallback) or a
      scenario op. CI's sweep then found the run window two days long on
      dense seed 144 (`model.py` let the gauge's readings inside a period
      hold it; the engine follows §2.1): fixed in `model.py`, with two
      probes, three mutants and the seed as a named regression, and §2.4e
      now says what holds the window. Open beside it: `model.py` applies a
      `unitRain.gaugeMapMm` without `gaugeMapSource`, which `runModel`
      ignores with a warning (an input the API refuses; `unsupported()`
      should name it). The harness's structural checks (named
      regressions, mutants' texts, coverage keys) are now
      `test_verify.Structure`, run without the engine.
      **Done (2026-12-26):** the rest of §2.4e within reach. Now modelled
      and compared: rain-source periods beside a gauge MAP (§2.4h rule 2)
      and beside a reference gauge (probes `rain-source-gauge-map`,
      `rain-source-reference`, 6 mutants), and fitted factors (`'fit'`,
      probes `rain-source-fit`, `-reanalysis`, `-thin`, 11 mutants).
      `unsupported()` now refuses `unitRain.gaugeMapMm` without
      `gaugeMapSource` by name (the point left open on 2026-12-25). No
      engine behaviour departed from the docs. Left of §2.4e: (1) the
      generator (`add_rain_source_periods`) still draws no period beside a
      gauge MAP or a reference gauge, and no fitted period: only the
      probes reach them. Drawing them changes which seeds carry periods,
      so it needs a full sweep (CI) and a look at the two named
      regressions; (2) still refused by name: the named reanalysis
      fallback, the quantile map, a gauge in CHIRPS, periods beside the
      catchment's station, a station that is the catchment gauge, a
      scenario op or unreliable periods on the alternative gauge;
      (3) §2.4e doesn't say, and no case pins: whether the run window
      follows the alternative series' days in a month without a fitted
      factor; what a fit gives when the alternative ÷ reference ratio is
      0; whether the pooled ratio of a `'fit'` needs the §2.4b minimum
      sample (the engine agrees that it does on `rain-source-fit-thin`;
      the text should say so); whether the API refuses a `provenance` on a
      fitted period.
      **Done (2026-12-26, later the same day):** (1) and (3) above. The
      generator now draws fitted periods and periods beside a gauge MAP or
      a reference gauge (28 of the random seeds 1–200 and 65 of the dense
      became different networks; the two named regressions,
      `regress-dense-3021` and `regress-dense-144`, now run kept inputs,
      `verify/regressions/*.json`, since the change moved both seeds and
      dense 3021 would have lost the shape it pinned, 179 volume days
      become 171). The five points §2.4e left open are written into it,
      each with a probe (`rain-source-fit-pool-90`, `-zero-ratio`,
      `-as-recorded`, `-provenance`, `-window-no-factor`); 356 mutants in
      all then (366 since the kept readings, below). No engine change. Open beside it:
      (a) no generated network of seeds 1–200, random or dense, reaches a
      fitted period whose alternative ÷ reference ratio is 0; only its
      probe does (an observation: widen the draw if that rule changes);
      (b) `model.py` `rain_source_unsupported` counts a dropped period's
      span: a fitted period with a `provenance` is dropped as the engine
      drops it, but a later period that overlaps it is still refused ("the
      API would refuse") where the engine keeps it (an invalid period is
      dropped before the overlap check, `resolveRainSource`). Conservative:
      such an input is not compared, never compared wrongly. Fix with the
      next change to that function;
      (c) not checked: the §2.4b fit also leaves out the water years of a
      kept-dry stretch that bias-corrected CHIRPS contradicts (the keep-dry
      guard), while the `'fit'` catchment side in `rainSourceFactors`
      trusts every kept-dry day outside the low-vs-CHIRPS years and has no
      such guard. §2.4e says "flagged zero runs not kept dry" and nothing
      about the guard. Whether a guarded year should be out of the era's
      ratio too is a question for the hydrologist (#953). The cross-check
      reaches it since the keep-dry periods below: `verify/` and the engine
      both keep the doubted year in the catchment side, as the text is
      written (probe `dated-keep-dry-rain-source-fit`).
      **Done (2026-12-26, kept readings):** `keepReadings` (§2.4d) is
      modelled and compared (probes `keep-readings-chirps-fit`,
      `keep-readings-fit`, `-fit-as-recorded`; 9 kept-readings mutants), and
      a rain-source period over a dropped one is compared (1 more mutant,
      366 in all; (b) above). The generator's `add_keep_readings` (its own
      stream) plants a detectable accumulation, blank days before a reading,
      in 8 % / 20 % of the networks and keeps most of their readings. Every
      probe and seed agreed with `runModel`: no engine change. §2.4d left
      open what the blank days before a kept reading run as; `verify/` read
      it as "the detection is gone" (they are filled as any blank day is),
      the engine agrees (the mutant "the blank days before a kept reading
      run dry"), and §2.4d's *Interplay* now says so. Open beside it:
      (d) *done later the same day:* keep-dry periods (§2.4c, §2.4b's guard)
      are modelled and compared (probes `dated-keep-dry*`), the refusal
      lifted. This item had supposed that the guard only warns; it also takes
      the doubted run's water years out of the §2.4b fit, so it moves the
      factors;
      (e) *done later the same day:* listed accumulations
      (`addAccumulations`, §2.4d) are modelled and compared (probes
      `dated-listed*`), the refusal lifted except for a listed window with no
      catchment reading (below). 40 mutants with (d);
      (f) §2.4c–d don't say what a run does with an entry of another shape
      (no reason, a backwards range, a water year beside dates) in any of the
      four dated lists. `verify/` refuses those by name
      (`model.dated_periods_ok`) rather than guess; api.md may already refuse
      them (not checked). Either say so in §2.4c–d or leave the refusal (#953
      asks it of the kept readings);
      (g) the generator's first-stream "untagged accumulation" has been
      inert since engine 1.84.0: `generate.py` writes zeros before the
      accumulated total, and from 1.84.0 a recorded 0 ends a run, so none of
      seeds 1–200 (random or dense) held a detected window on the catchment
      gauge from that draw; only probes reached §2.4d there before
      `add_keep_readings`. Left as is, since the old draw can't be removed
      without moving every seed. Next time seeds move anyway: drop the
      zero-writing draw, or keep it as the "zeros then a reading is real
      rain" case it now is and say so in its comment;
      (h) `add_keep_readings` keeps the reading in about 70 % of its
      networks, not the half its draw says (32 of 45 over seeds 1–200 of
      both kinds). Not investigated (the stream's seeds are close multiples;
      the first draw is conditioned below 0.08 / 0.2). Harmless: the unkept
      control is still drawn (random 43; dense 8, 43, 101, 151, 172).
      **Left:** Reserve rule tables A1–A7 (§2.9c–d), forecast mode
      (§2.4f), calibration (§2.10, §2.10b), the rest of rain-source periods
      (§2.4e: what the 2026-12-26 note above lists), the
      areal correction (§2.4g), the CHIRPS
      quantile map (CR-23), the
      non-default data-quality limits (§2.10a), scenario ops other than
      `climate.delta`, the outlook-only settings and the pinned factors.
      Suggested next slice: rain-source periods. **Trigger:** the
      next engine change to any of these features (its PR adds that feature
      to `verify/` first, so the change lands against an independent
      reading), #258 merging (drought restrictions), or before the first
      licence evidence pack relies on one of them, whichever comes first.
- [ ] **The keep-dry guard misses a water year whose kept days have no
      CHIRPS: engine and documentation disagree** (2026-12-26, found by the
      cross-check; the engine is not changed). model.md §2.4b says "the water
      years of the kept days are left out of the fit whole";
      `keptDryChirpsOver` (`packages/engine/src/rain.ts`) adds a day's water
      year only when that day has a CHIRPS reading. Smallest input: one
      flagged run kept dry from 1 August to 31 December 2014, CHIRPS blank in
      August and September and 5 mm a day from 1 October, and the gauge at
      1.5 × its usual ratio to CHIRPS in the rest of water year 2013 (else
      the factors don't show it). The run is doubted; the engine leaves water
      year 2014 out of the fit and keeps 2013. `verify/` keeps the text's
      reading (`test_doubted_keep_dry_years`), so an input that reaches this
      disagrees. **Durable fix**, by the hydrologist's answer (#953): add the
      year before the reading check, with an `ENGINE_VERSION` bump, or say in
      §2.4b that only years CHIRPS contradicts leave. **Trigger:** that
      answer.
- [ ] **Listing part of a kept-dry run as an accumulation can end the
      guard's doubt** (2026-12-26, a question for the hydrologist, #953). The
      keep-dry guard doesn't count a kept day inside a listed accumulation
      (it is spread, not dry), so a keep-dry it would doubt can fall under
      the limit (probe `dated-listed-in-keep-dry-guard`). model.md §2.4b
      states it as the engine's present behaviour. **Trigger:** the answer.
- [ ] **A listed accumulation with no reading still bars a later one**
      (2026-12-26, found by the cross-check; `rainAccumulations` in
      `packages/engine/src/accumulation.ts`). A listed window with no
      catchment reading is ignored with a warning, yet a later window that
      overlaps it is skipped: with windows 15–20 November, all blank, and
      18–23 November, 50 mm on the 23rd, neither is spread. A window skipped
      for overlapping bars nothing, so this looks unintended. model.md §2.4d
      states it as the engine's present behaviour, and `verify/` refuses such
      a window. **Durable fix:** put a window on the `listed` list only when
      it has a reading, with an `ENGINE_VERSION` bump and a probe.
      **Trigger:** the hydrologist's answer (#953), or the next change to
      that function.
- [x] **A fourth full page load of the Settings tab fails in e2e** with
      `net::ERR_INSUFFICIENT_RESOURCES` / "Failed to fetch dynamically
      imported module" against the Vite dev server (:7801). Done 2026-09-24:
      e2e now runs against a production build of the frontend
      (`vite build` into `frontend/build-e2e/` with the e2e API URL baked in,
      served with the SPA fallback by `e2e/support/static-server.ts`), which
      also matches production. Measured with `tests/repeated-loads.spec.ts`
      (six `page.goto(…?tab=settings)` in a row, `--workers=1
      --repeat-each`): dev server 3 of 3 failed at the fourth load; built site
      5 of 5 passed. That spec stays as the regression guard.
      `E2E_DEV_SERVER=1` still runs against `vite dev` for debugging
      ([e2e/README.md](../e2e/README.md)). Specs that already navigate between
      tabs in the app rather than with repeated `page.goto` can stay as they
      are: that is how a user moves around anyway.
- [x] **e2e runs from parallel worktrees share one `water_e2e` database and
      fixed ports** (:3101 and :7801). Fixed 2026-09-25: each checkout gets a
      slot (`e2e/support/env.ts`): the main checkout and CI keep :3101, :7801
      and `water_e2e`; a git worktree gets :3101+slot, :7801+slot and
      `water_e2e_<slot>` from a hash of its path; `E2E_SLOT` overrides. A
      slot clash fails on the port at start-up, before global setup touches
      the database. CI runs the suite as 14 shards on one shared build
      (e2e/README.md § CI). The flakes seen under load (`chirps-bias`,
      `data-quality`, 2026-09-24) were never reproduced alone; if either fails
      on its own, look for a missing readiness signal on reload rather than a
      longer timeout.
- [x] **Wall-clock test flakes under load** (2026-09-24): the timing
      checks moved out of the unit suite into `*.perf.test.ts` vitest
      `perf` projects (median of 7 after a warm-up, serial), run with
      `pnpm test:engine:perf` / `pnpm test:backend:perf`, not by
      `pnpm test` or CI. The backend's 50 ms example-catchment budget
      then failed even alone (median 75–80 ms, 2026-09-26): the run had
      grown feature by feature, not through one bug. Bisecting the first
      example's GR4J run (warm, outside vitest) found two steps, B4
      multi-day accumulations (merge b042b363, ~49 → ~54 ms: a second
      CHIRPS fit) and WP-3.4 assurance of supply (merge c789b325, ~62 →
      ~70 ms: the water account), on top of a steady climb as each WP
      added output series. The profile's costs were generic, not new
      physics: copying ~150 output series (≈ 830 000 values) with
      `Array.from` on typed arrays (~14 ms), `monthOfEpochDay` /
      `waterYearOf` allocating a `Date` per call in every per-day loop
      (~5 ms), and the water account's per-day keyed sums (~5 ms). Fixed
      at the source (an indexed copy, integer calendar arithmetic checked
      against `Date` day by day, column-wise sums in the same node order,
      and the CHIRPS fit working out each day's water year once); every
      output is bit-identical (hash of the full output of all three
      examples × both runoff models), so no ENGINE_VERSION bump. Warm run
      ~63 → ~27 ms; the test's own median 75–80 → ~42 ms. What is left
      above the warm figure is JIT warm-up: the test times runs 2–8 of a
      fresh process, and the first few run at 55–75 ms before V8
      optimises the run path. Run it alone.
- [x] **Frontend bundle split by tab** (2026-09-24): the catchment
      workspace loads each tab (and the Add data / series preview dialogs)
      on demand (`common/Lazy.svelte`, architecture.md § Code splitting).
      Largest chunk 130 → 37 KB (ceiling 41 KB); opening a catchment ~298
      → ~89 KB. The total was already 383 KB against a 295 KB ceiling on
      main (help centre, new tabs' code, engine code), so its ceiling went
      *up* to 411 KB (405 KB measured).
- [x] **Bring the total bundle down** (issue #9, 2026-09-25): −6 KB (419 →
      413 KB on main at merge; main had already passed the old 411 KB ceiling,
      now 419), from `build.target: 'es2022'`. Help tips
      load the help text off the critical path (−26 KB on each tab with a
      tooltip; the total doesn't move). Measured and rejected, with the numbers
      in the guard's change log: sharing the engine with the calibration
      worker (−13 KB total but +23 KB on a catchment's cold open) and
      `experimentalMinChunkSize` (1–4 KB, cold loads grow).
- [x] **Engine code followed phantom imports into pages** (issue #9 second
      pass, 2026-09-26): Rollup treated every engine module as possibly having
      side effects, so a page that reached a module through the
      `@water-management/engine` barrel depended on it without calling it.
      `frontend/vite.config.ts` now marks the engine side-effect free
      (`frontend/src/lib/engineSideEffects.test.ts` fails on any top-level
      statement in `packages/engine/src`). First loads: farm pages −13 KB,
      share −13, home −9, a catchment −8 (that code now loads with the Data,
      Settings and Runs tabs, +6 each). The total stays 815 KB.
- [x] **Stop shipping the engine twice** (issue #9, done 2026-09-26; numbers
      in the bundle guard's change log). The calibration worker is an entry
      of the page build (`frontend/vite.config.ts`, `autocalWorkerChunk`; the
      page takes its URL from `virtual:autocal-worker-url`), so it imports the
      engine code it shares with pages from shared chunks instead of carrying
      a 62 KB copy. First, the small things pages read moved out of the
      modules that hold the run, fit and ensemble code, since a chunk holds
      whole modules: `version.ts`, `prepare.ts`, `calibrate/params.ts`,
      `calibrate/objectives.ts`, `runoff/params.ts`, `runoff/pet.ts`,
      `reference/wr2012Settings.ts` (+ `wr2012Resolve.ts`),
      `uncertainty/options.ts`, `network/damCurve.ts`, and `waterYearOf` /
      `waterYearLabel` into `calendar.ts` (docs/architecture.md § Code
      splitting; `frontend/src/lib/engineSplit.test.ts` keeps them apart).
      Measured against main @ e9c88b2, gzip: total 919 → 899 KB; compare
      114 → 92; a catchment on Runs 256 → 249; report 192 → 187; Settings
      212 → 211; home, farm, share and the other tabs within ±0.6 KB. The
      trade-off: the Data tab 195 → 197 and its series preview 210 → 214,
      where engine code the worker also runs is now several small shared
      chunks. A fit started from Settings fetches 45 KB of worker code (was
      62); a cold worker with nothing cached is 74 KB over 23 files. The
      guard's worker ceiling is now 35 KB (the worker's own code, 33), and it
      fails if the worker stops importing from `chunks/`. The spreadsheet
      workers stay separate bundles: the export worker imports only engine
      types, and the import worker's engine code (date helpers,
      `zeroRainRuns`, two farm constants) is ≤ 6 KB gzip, where sharing would
      bring whole engine modules and more requests into a one-off download.
- [x] **The Runs tab no longer carries the whole help text** (it was 26 KB
      gzip on top of the page, through `WaterStoryPanel` → `PictureTour` →
      `lib/help/guides.ts` → `lib/help/content.ts`). Fixed by removing the
      "Where the water went" panel, which repeated figures the summary cards,
      the self-checks' water balance and the runoff model panel already show;
      no project-page component imports `lib/help` now. If PictureTour comes
      back to an app page, give it a small `id → title` map for its guide links
      first, so it stops importing `guides.ts`.
- [x] **Win back bundle weight** (issue #9 third pass, 2026-09-26): total
      977 → 887 KB gzip merged over main @ ed1d29a (970 → 880 on 1ded742),
      from a per-module attribution of a sourcemapped build (numbers in the
      bundle guard's change log). The
      run export writes its own OOXML (`spreadsheet/export/writer.ts`, the
      bytes SheetJS wrote, pinned by a byte-for-byte test against the old
      path): export worker 88 → 10.5 KB. Svelte's runtime ships as one
      chunk (`svelteRuntimeChunk`): −12 KB total and every first load 3–6 KB
      lighter. The spreadsheet workers now get the engine treeshake rule
      (−0.7 KB). Ceilings: total 892, spreadsheet worker 32.
- [x] **Component CSS repeated across files** (issue #9, 2026-09-26):
      `.small` (53 copies), `.u` (22) and the `.seg` segmented control (5)
      now live once at the end of `app.css` (architecture.md § Shared CSS),
      pinned first by `e2e/tests/shared-css.spec.ts` (light/dark,
      phone/desktop, the report in print, the override editor's
      three-button switch). Total −1.0 KB gzip (over origin/main @ 1a8d058:
      891.7 → 890.7 KB, 913 069 → 912 108 bytes), not the 2–3 KB estimated:
      most copies sat in shared chunks where gzip already folded them. Runs
      and the report load 0.2 KB less, Network, Data and Settings 0.1; pages
      that use none of them (home, sign-in, /farm, /share) ~0.06 KB more. A
      computed-style crawl of 15 screens × 2 themes × 2 widths (1 328
      elements) matched before and after except two intended changes: the
      Network tab's three-button layout switch (since replaced by the map,
      issue #17) squared its middle button, which had all four corners
      rounded, and four components that wrote `class="muted small"` with
      no `.small` rule (History, the Runs tab's run-inputs panel, Yield,
      Forecast) now render it small. Measured and not moved: the spinner
      (−0.3 KB total, +0.1 KB on /farm, /share and sign-in), `.stat dd.sub`
      (−0.07 KB; would leak into three components that style it their own
      way), the Settings sections' repeats (one lazy chunk already).
- [x] **Cut weight for issue #17's pages** (issue #9, 2026-09-26): total
      966 722 → 953 006 bytes gzip (945 → 931 KB by the guard's rounding;
      ceiling 949 → 935), from a per-chunk and per-module attribution of a
      sourcemapped build. The weight left is mostly content (help text
      62 KB, uPlot 22, Svelte's runtime 21, SvelteKit's client 11) and
      split overhead (~63 KB in the JS, ~30 KB in 109 CSS files), not dead
      code: tree-shaking already drops unused exports and components, no
      module ships twice outside the two spreadsheet workers (~1 KB), and
      no global CSS class is unused. Removed: preload lists without chunks
      the importer already has (−2.3), the Runs tab's six always-rendered
      panels back in its chunk (−6.8), the report's server-PDF controls in
      its chunk (−0.4), Svelte's scoping class `s<hash>` (−2.6), 7-character
      file hashes and CSS files by hash alone (−2.7) (architecture.md §
      Code splitting). Moved: the Invite farmers dialog is its own chunk
      (+1.2 total), taking the workspace page chunk 40.7 → 38.5 KB. Numbers
      per step in the bundle guard's change log.
- [x] **Per-chunk ceiling vs always-rendered lazy panels** (issue #17,
      2026-09-26). The bundle guard now measures the workspace tab chunks
      (the modules the catchment page's `LOAD` map imports lazily, found
      through the chunk map `vite.config.ts`'s `chunkModuleMap` writes to
      `.svelte-kit/output/client/.vite/`) against a 60 KB ceiling of their
      own, apart from the 42 KB page and route ceiling; it fails if it finds
      no tabs, a tab in more or fewer than one chunk, or a tab in the
      workspace page's chunk. The Settings tab took back its data feeds,
      scheduled reports, API keys, outcome and outlook settings and
      pan-coefficient helper (~−6.5 KB total; the tab 57 KB), the Runs tab
      its plausibility checks (~−1.3 KB; 27 KB). The uncertainty and outcome
      panels this entry counted for Runs had already moved into the River &
      reserve tab's chunk. Total 987 → 979 KB (numbers in the guard's change
      log). Left as they are: the Overview's lazy panels (Flow vs reserve,
      Supply by farm, Share links) would fold into the workspace page chunk,
      the one every catchment's cold load pays for, under the page ceiling;
      and Flow vs reserve and the water-year bars are shared with other
      tabs, so they stay chunks of their own.
- [x] **Compare runs' always-rendered lazy panels** (issue #17,
      2026-09-27). CompareView imports the paired uncertainty band, the
      daily series overlay and the days below the reserve each year
      statically: every comparison renders all three. The band (used only
      there) is now in Compare runs' chunk: 14.3 + 1.7 CSS → 17.1 + 1.8 CSS
      KB, under the 60 KB tab ceiling. The overlay and the reserve years
      stay chunks of their own, since the Scenarios and River & reserve
      tabs load them lazily, but Compare runs now preloads them with its
      chunk instead of fetching them after it renders. Total 1 051 240 →
      1 049 897 bytes gzip (−1.3 KB, 319 → 315 files); `/compare`'s cold
      load with everything it renders 154.2 KB in 65 files → 153.0 KB in
      61, with no second round of requests.
- [x] **The home page loads the import dialog on demand** (issue #9,
      2026-09-26). It was estimated at ~7.5 KB; with the engine's series
      provenance and kinds code only it used, home's first load fell 81.5 →
      65.5 KB gzip. The total rose 889.4 → 891.5 KB (extra chunks; no
      ceiling moved). Warmed on hover or focus of the import buttons;
      `project-import.spec.ts` pins the keyboard path (Enter opens, focus
      moves in, Escape closes and returns focus) and a failed download;
      `components/import/homeSplit.test.ts` keeps the page off the import
      code. Pinning the keyboard path found that `Dialog` couldn't be
      reopened straight after Escape (its `close` event is queued, so the
      bound `open` lagged); it now follows `cancel` too.
- [x] **A failed chunk download can't be retried without a reload.**
      `common/lazy.ts` forgets a failed import and `Lazy.svelte` offers
      "Try again", but browsers keep a module that failed to fetch in the
      page's module map (HTML spec; checked in Chromium with the home
      page's import dialog), so the same `import()` fails again at once and
      "Try again" never recovers. The home import dialog offers a reload
      instead. Durable fix for the workspace: have `Lazy.svelte`'s retry
      reload the page when nothing is unsaved, or tell the user to save and
      reload when something is (the save bar knows), and correct the
      comment in `lazy.ts`. Trigger: the next change to `Lazy.svelte`, or
      a report of a stuck "Try again".
      **Done 2026-09-26:** a failed chunk now says what failed and offers
      **Reload page** (`common/ChunkFailed.svelte`), never "Try again", and
      never reloads by itself. With unsaved changes it says so; the reload is
      a plain `location.reload()`, so the page's `beforeunload` guard asks
      first (`provideUnsaved()` in `common/chunkFailed.ts`: the workspace's
      model editor and a scenario's override editor). No "Save, then reload"
      button: the save bar stays on screen, and saving can be refused (model
      issues), so the user saves and then reloads. `lazy.ts` says why a
      rerun or a cache-busting URL can't recover. The third, fourth and
      fifth users made the shared piece: `Lazy`, the home import dialog, and
      three sites found on the way that had the same bug: the workbook
      reader in the import dialog (a failed download left it stuck on
      "Reading…" with the file input disabled), Overview's "Set up alert
      emails" (did nothing), the report's human-impact tables and the root
      layout's language catalogue ("Try again" that couldn't work).
      `e2e/tests/lazy-chunk.spec.ts` pins them (the layout's catalogue
      aside: its chunk has no name or content a test can block it by).
      Total bundle 891.5 → 892.8 KB gzip.
- [x] **Three dynamic imports still report a failed chunk as a raw error.**
      The run's workbook export (`export/DownloadMenu.svelte`, "Workbook
      failed: Failed to fetch dynamically imported module …") and the
      account's data export (`routes/account/+page.svelte`) show the
      browser's message, and pressing again fails the same way; the
      verify-email banner (`routes/+layout.svelte`, `{#await import(…)}`)
      is silently missing. Nothing is stuck or lost. Durable fix: catch the
      `import()` on its own and say it the `ChunkFailed` way, as the
      workbook reader now does. Not done with the rest because each needs
      more than a swap: the menu's status line is an inline `aria-live`
      span with no room for an alert and a button, and the account page is
      a translated surface, so its message needs `t()` wording and the
      translation sheet (`ChunkFailed` is English, which the layout's
      catalogue failure can use only because the catalogue is what failed).
      The banner may well stay silent (a reminder, not the page). Trigger:
      the next change to either export or the banner.
      **Done 2026-09-26:** all three say it the `ChunkFailed` way. The
      workbook download shows a compact alert below the menu (the status
      line keeps its own errors). The account page words it with `t()`
      (`ChunkFailed` now takes `text` and `reload`), on the translation
      sheet. The banner says so in its place rather than vanishing, since an
      unconfirmed address holds back pending invitations; the layout words
      it with `msg()` through the i18n module when the page loaded it, else
      English. `lazy-chunk.spec.ts` covers each. Total bundle 894.0 KB gzip
      (the guard rounds up and prints 895, its ceiling: under 1 KB left).
- [ ] Soak the fuzz tests after any engine change:
      `FUZZ_CASES=20000 pnpm -C packages/engine exec vitest run src/fuzz`
      (the random cases moved from `run.invariants.test.ts` into the shard
      files; GR4J only since engine 1.0.0). **Engine 1.0.0 (2026-09-26,
      issue #16): 20 000 cases with `FUZZ_MAX_FAILURES=100` passed** once
      seed 2909 was fixed: the doubled-crop-area law is now checked with
      annual borehole caps off, since more demand uses a cap up earlier and
      moves the lagged stream depletion in time (the cap working, present
      on main before #16; `checkGroundwater` still checks the caps).
      **20 000-case soak on engine 1.20.0 (2026-09-28, issue #68,
      `FUZZ_MAX_FAILURES=100`, seeds 1–20 000, 13.5 min): failed on 5 seeds**,
      tracked in issue #164: the doubled-crop-area law on 4536, 10028 and 11421
      (rises up to 0.29 → 0.49, too large to be noise) and ulp-scale noise on
      10306 (a depletion infeed of 1e-6 with nothing pumped) and 15467
      (supplied 1 ulp above demand). No soak since 1.0.0 had scanned
      seeds above 2 000, so any engine from 1.1.0 to 1.20.0 may have introduced them.
      **Diagnosed and fixed (2026-09-29, engine 1.24.0).** Bisected over the
      engines with history (1.2.0, then 1.15.0–1.20.0; 1.3.0–1.14.0 were
      squashed by the repo recreation): all five pass on 1.2.0; 4536, 10028,
      11421 and 15467 fail from 1.15.0 and 10306 from 1.19.0, and the
      diagnosis names the feature behind each. **4536, 10028: the law, not
      the engine.** A primary dam-target borehole tops the dam up only on a
      day it is drawn for demand (engine 1.8.0), so more demand switches it
      on like a drought trigger, and the stored groundwater seeps on
      downstream or its stream depletion lands on a flood day. The law now
      runs those units as supplemental (`droughtBoreholesAsSupplemental`).
      **11421: engine float noise.** Behind that trigger it was seed 1774's
      noise again (a supplemental top-up leaving the demand an ulp of a
      1.4e6 m³ dam short), now counted as failed days of time reliability.
      Fixed in `groundwaterDay`: a unit that pumped all it was asked for
      leaves the dam supplying the demand exactly. **15467: engine float
      noise.** Off-take water used + the rest rounded one ulp above demand
      (engine 1.14.0); the supply is clamped to D. **10306: check noise.**
      `checkGroundwater` works the infeed back from a 6.2e9 m³ depletion
      deficit, and its tolerance now includes that scale. Each seed is a
      named test (`run.invariants.test.ts`, `boreholes.test.ts`).
      **20 000-case soak on engine 1.24.0 (2026-09-29,
      `FUZZ_MAX_FAILURES=100`, seeds 1–20 000, 4.8 min on four shards):
      passed.**
      **Owed for engines 1.1.0 and 1.2.0** (2026-09-27, superseded by the
      1.20.0 soak above): no 20 000-case soak
      is recorded since 1.0.0. Machine time only (15–20 min);
      run it on its own, not beside e2e or another session's tests.
      **Engine 1.3.0 (issue #64, 2026-09-27): a 2 000-case soak** (the new
      rule-table charge and base-flow modes drawn in) passed except **seed
      1774**, which fails with or without them (it has no rule table):
      doubling crop areas raised n14's supply fraction 0.9999999999964 →
      0.9999999999984, a 2e-12 rise. **Diagnosed and fixed in the check
      (2026-09-27, no engine change):** float noise. n14's dam seeps all it
      holds each day and a supplemental dam-target borehole (1e9 m³/day,
      cap off under `droughtBoreholesAsSupplemental`) refills it to dead
      storage + demand ≈ 2.19e5 m³, so `avail + gd − dead` returns the
      demand only to an ulp of 2.19e5 (2.9e-11 m³). Every short day was a
      top-up day, none short by more than 1.49 ulp; Σ(D − G) ≈ 2.1e-9 m³ in
      both runs over Σ D = 639 → 1278 m³, so 1 − fraction halved. The
      noise is absolute, not relative to demand, so `checkDoubledCropAreas`
      now allows each fraction (and volumetric reliability) 4ε × the farm's
      largest volume ÷ its mean demand (floor 1e-12), the catchment's
      likewise; a named seed-1774 test pins it, and the real rises in
      `boreholes.test.ts` still fail the law. A 2 000-case soak on 1.5.0
      (`FUZZ_MAX_FAILURES=100`, seeds 1–2000) then passed. The
      20 000-case soak is still owed.
      **Seed 921 fixed in engine 0.19.0** (2026-09-24): the transfer room
      cap (N4) ignored the receiving dam's own rain, evaporation and
      seepage, so a leaky dam was topped up short by a fixed volume and
      doubling demand raised its supply fraction. The room is now
      `cap − (Q[t−1] + Pd − E − Sp) + D − scheduled` (model.md §2.6),
      `checkTransferLimits` reads it the same way, and a named seed-921
      test pins it. A 2 000-case soak on 0.19.0 passed for both runoff
      models.
      **20 000-case soak on 0.19.0 (2026-09-24) failed**, stopping at the
      3-failure cap per model (legacy scanned seeds 1–8984, GR4J 1–17277),
      so later seeds are unscanned. **20 000-case soak on 0.21.1
      (2026-09-25, `FUZZ_MAX_FAILURES=100`, seeds 1–20 000):** GR4J passed;
      legacy failed on one seed, 14313 (order invariance, below). Repro any seed with
      `FUZZ_SEED=<n> FUZZ_CASES=1 pnpm -C packages/engine exec vitest run src/fuzz`.
- [x] **Order invariance: EWR days not met off by one (seeds 4014, 8984,
      9681).** Fixed in engine 0.19.1 (2026-09-25). The cause was not the
      summing order of E but which farms counted as having an impact at all.
      A farm's net impact e was called noise only against its own *flows*, and
      two cases slipped through: a full dam spilling its runoff (e = I − spill
      cancels at the scale of the storage, ±1e-11, seed 4014), and an empty farm
      below one whose outflow carried a 1e-13 residue (seed 8984). Either came
      out positive in one node order and 0 in the other, so the farm was charged
      for a day. `network/attribution.ts` now sizes the noise by every volume in
      the balance: the farm's flows, its dam storage (today and yesterday) and
      the flows and storage of the nodes draining into it. The threshold is
      applied before E is summed, so Σ charges = D* still holds. Two scales
      that were tried and rejected: every upstream farm's flows, and the
      site's shortfall D. Both are too coarse and zeroed real impacts on fuzz
      networks. **0.19.2 (same day):** the 20 000-case soak showed 0.19.1's
      1e-12 of dam storage was still too coarse (it zeroed real ~1e-6 m³
      impacts beside a 10⁶ m³ dam; seeds 9051, 11240, 15426 failed
      `checkEwrAttribution`), so the storage and upstream terms now use
      `RESIDUE` = 1e-14 (~45 ulp), the size of the residues actually seen. Tests: `attribution.test.ts` › "a float residue at the scale
      of a dam or an upstream flow is not an impact", `run.invariants.test.ts`
      › "engine 0.19.1: …" pins the three seeds.
- [x] **Doubling crop areas raised supply by 0.0015–1.5 pp (seeds 4197,
      7686, 15979, 17277).** Fixed in engine 0.21.1 (2026-09-25); an engine
      bug, not hydrology, so `checkDoubledCropAreas` is unchanged. The
      earlier guess (rain on the dam, dead-storage threshold days) was the
      symptom: in all four the doubled run's dam was *fuller* than the base
      run's on some days. Ablation: every seed passes with dam evaporation
      off, with no dam surface, or with every b = 0.7; each had a dam with
      b > 1 (3, 2.34, 3, 3) and a mean depth of 0.5–32 mm. The daily step
      applies the start-of-day surface to the whole day, so for b > 1
      `Q[t−1] − E − Sp` falls as `Q[t−1]` rises once a day's evaporation
      exceeds 1/b of the dam: seed 15979's base dam (149 m³, b = 3, 1.6 mm
      deep when full) evaporated entirely while the doubled run's slightly
      lower one (144 m³, 10 % less surface) kept 3 m³, and over ~20 days the
      farm got more than twice the water (0.838 → 0.870). Rain on the dam had
      the right sign throughout (a lower dam caught less, until the
      inversion made it the fuller one). The real process, a dam evaporating
      as its surface shrinks, is order-preserving for any b, so this is the
      scheme's artefact. Fix: for b > 1, E ≤ (1 − seepage) × Q[t−1] / b
      (`network/simulate.ts` `damDay`, `verify/checks.ts`, the day-trace
      formula; model.md §2.7a, engine-audit.md N2); never binds for b ≤ 1.
      `persona-hydrologist` (simulated, 2026-09-25) agreed it is an artefact,
      rejected neutralising it in the check, called the cap defensible as a
      documented limiter (it understates evaporation on extremely shallow
      dams; the uncapped step overstated it), and recommended narrowing the
      range to b ≤ 1 (next item). Tests: `run.test.ts` › "engine 0.21.1:
      with b > 1 a fuller dam never ends the day with less water",
      `run.invariants.test.ts` › "engine 0.21.1: doubling crop areas …".
      The random-cases tests' failure cap is now `FUZZ_MAX_FAILURES`
      (default 3; model.md §6).
- [x] **Order invariance: a transfer source at its reserve (legacy seed
      14313).** Found by the 20 000-case soak (2026-09-25; the earlier soak
      stopped at seed 8984). The only rule into a farm drew from a dam sitting
      exactly at its reserve, so `free = Q_src[t−1] − reserve` came out as 0
      or as one ulp depending on node order, and attribution charged that
      residue to the receiving farm. **Fixed in engine 0.21.1:**
      `network/attribution.ts` sizes the noise by the dams at both ends of the
      day's transfers too, the same `RESIDUE` rule as 0.19.2. Pinned in
      `run.invariants.test.ts` beside the 0.19.1–0.19.2 seeds.
- [x] **Order invariance: Reserve rule tables (engine 0.24.1, 2026-09-25).**
      The first 20 000-case soak with rule tables in the fuzz generator
      failed on 18 seeds per model. Two tables for one site were resolved by
      list order (now neither is used, with a warning; the API already
      refused such a list), and a site's natural flow summed in display order
      moved the percentile across a flat stretch of the table's natural
      curve (now summed in node-id order, and a flow within 1e-12 of a curve
      point counts as reaching it). Seeds 3238, 6191, 17126, 18472 pinned in
      `run.invariants.test.ts`; the flat-curve case in `assurance.test.ts`.
- [x] **Order invariance: list-order float sums tipped thresholds (engine
      0.26.1, 2026-09-25).** The first 20 000-case soak generating other
      users, boreholes and land cover (engines 0.22–0.24) failed order
      invariance on 11 legacy and 16 GR4J seeds with real differences
      (outflow 7988 vs 8469 m³/day, a dam's area 73.6 vs 0, a user's EWR days
      not met 209 vs 210). One mechanism throughout: sums over lists in
      display order (the farms' flow shares and the catchment area Σ farm
      area, a farm's crops and crop areas, the priority users' claims and
      upstream share totals, land-cover patches, transfer rules, the EWR
      attribution's impacts) differed in their last bit when the lists were
      reordered, and a threshold turned the ulp into a result: a dam sitting
      exactly at its drought-borehole trigger (seed 3899: 481.22408531730883
      vs …088 m³, 116 938 m³ pumped in one order, none in the other), a dam
      running dry in one order and keeping a residue with a surface in the
      other (5703, 15208, 17002), the catchment area and so every natural
      flow (7094). None of the new elements had an order rule of its own
      that was wrong (users are served by position, boreholes are per node,
      patches add linearly); the noise predates them, they only added the
      thresholds that amplify it (and 14313 above was the same class).
      **Fixed at the source:** every sum feeding the balance runs in id
      order (`packages/engine/src/order.ts`; model.md §6 "The ordering
      rule"), and `checkOrderInvariance` now requires every daily series to
      be **bit-identical** in any display order, so a new list-order sum is
      caught even where no threshold amplifies it (the summary keeps its
      float tolerance). No documented result changed (engine-audit.md
      unchanged): only last bits and the tied threshold days move. Tests:
      `order.test.ts` (one case per sum, on values whose sum depends on the
      order), `run.invariants.test.ts` › "engine 0.26.1: …" pins the seeds
      of both models; `runoff/legacy.test.ts` now adds the area in id order.
- [x] **Dam area exponent above 1** (done 2026-10-01, engine 1.63.0, issue
      #90; provisional decision, to be confirmed by the client's hydrologist).
      Narrowed to 0 < b ≤ 1 (`DAM_AREA_EXPONENT_MAX`) in zod, the node form,
      the frontend model check and the scenario ops; `damLosses` runs an
      older document's b > 1 as entered, with the limiter and a warning that
      a save now needs b ≤ 1; the engine's random-network soak still draws b
      up to 3 for those documents, the scenario fuzz only up to 1. No
      migration: every write path (the model PUT, a project import, a history
      restore) parses through `ModelBody`, so the column's wider check holds
      only rows from before, and nothing is deployed yet. Was: validation
      allowed 0 < b ≤ 3
      (migration 006's check, `backend/src/model/validate.ts`,
      `frontend/src/lib/model/validate.ts`, `run.ts` `damLosses`,
      `verify/checks.ts`), but a single area–storage power law with b > 1 is
      not a real basin: any area–stage power law A ∝ hᵐ gives b = m/(m + 1)
      < 1, and published small-reservoir fits give b ≈ 0.65–0.85 (Liebe et
      al. 2005: 0.70). b > 1 happens only locally (a flat shelf at the top),
      which a power law can't represent anyway; that needs a stage–area–volume
      table. The persona hydrologist recommends narrowing to 0 < b ≤ 1: a new
      forward-only migration adding the tighter check `NOT VALID`, reporting
      or clamping rows above 1, then `VALIDATE`; the same bound in zod, the
      frontend, `damLosses` (warning) and the fuzz generator; the 0.21.1
      limiter stays for runs saved before. Deferred because it narrows what
      users may enter, so it is the real hydrologist's call. Trigger: the
      hydrologist review of N2 (engine-audit.md), or the first real dam
      entered with b > 1. (Resolved as above; the migration it proposed
      proved unnecessary.)
- [x] **Excel audit workbook export** (issue #68, 2026-09-29; the operator
      asked for it ahead of the trigger below). The Runs tab's Download menu
      offers **Audit workbook — *unit* (.xlsx)** after each farm's daily CSV:
      the chain F … AA as live Excel formulas over the farm's inputs (the
      catchment's rain, the evaporation depth, gross demand, effective rain
      used, the demand factor, H, I, J, Z as values), the dam storage carried
      from row to row, a Model sheet with the run's numbers and a daily
      largest-difference column (`verify/audit.ts`, `lib/spreadsheet/audit/`,
      api.md § Export). Written by the app's own OOXML writer (formula cells
      added; no SheetJS in the app); the bulk route pages the fetch, so the
      5 MB limit doesn't bind. The formulas are one expression tree that the
      engine evaluates, held to `runModel` on random networks. AB (a
      diagnostic that needs every upstream AA) is left out. It doesn't
      replace the `verify/` Python cross-check: the operator chose to rebuild
      that too (2026-09-30), and the two are complementary, one farm's
      formulas in Excel against the whole network from the docs (§ Verification).
      Original entry: an `.xlsx` for one farm, inputs as values, each working
      column as a live formula and a column comparing Excel's value with the
      model's, so Excel recomputes the model independently. Trigger was: after
      the client catchment run and the hydrologist persona review confirm it's
      wanted.
- [x] **The export worker carries the audit workbook's whole plan**
      (2026-12-26). Its gzip ceiling had gone 34 → 36 → 39 → 41 KB in two
      days, and every plain run export loaded that code without using it.
      *Done later the same day:* the plan and layout are a chunk the export
      worker imports only for an audit download
      (`frontend/src/lib/spreadsheet/export/job.ts` →
      `audit/download.ts`); the export worker went from 41 to 14 KB. The
      ceilings are `largestSpreadsheetWorkerKb` 34 (the import worker's now,
      33 KB) and the new `largestSpreadsheetChunkKb` 29, and the bundle guard
      fails if the export worker stops loading a chunk on demand. A failed
      chunk load shows the Download menu's reload message.
- [ ] **No end-to-end test of a failed audit chunk** (2026-12-26).
      `export/job.test.ts` covers the worker's message and the runner's
      rejection; the Download menu turning that rejection into the reload
      message (`DownloadMenu.svelte`) has no test. The older case beside it,
      a failed import of the runner itself, has one
      (`e2e/tests/lazy-chunk.spec.ts`). **Durable fix:** an e2e case there
      that aborts the audit chunk's request (`/workers/chunks/`) and expects
      the same text. **Trigger:** the next change to the Download menu.
- [ ] **Audit workbook: the farms it refuses today** (from issue #68). The
      workbook names and refuses a farm with
      priority users downstream, an allocation
      cap, a storage reset, a survey curve, a daily A-pan series on a dam, or
      a dam capacity that changes over the run (sediment, an in-service
      date), since its formulas carry the b023 core, the dam release rule,
      the river pump, boreholes, river off-takes and demand objects only. The code refuses more than this list names: also a hands-off
      flow, River to dam by month, a drought restriction rule, base-flow loss
      or gain, a crop supply table that splits the crops, crops supplied from
      or to another unit's dam, and a pool at a river abstraction in a run
      saved before engine 1.86.0 (river abstractions beside the dam, pools
      included, are carried since 2026-12-26, below).
      **Release rule done 2026-12-25**: pass inflow and fixed, the
      release X as a formula before irrigation (the month's amount an input
      column, the outlet a parameter), G, P and U reading it; the
      random-network test audits farms of both rules.
      **River pump done 2026-12-25**: what it takes, Gr, as a formula
      under each supply rule (river first, run of river, and trigger, whose
      switch is a working column carried from row to row with no run series
      beside it), the pump's capacity and the trigger and stop storages
      parameters, a pass-inflow release's target left in the river, G, P and
      U reading it; the random-network test audits farms of all three rules,
      alone and beside a release rule (each of the four with a pump that took
      water, asserted: the test puts the carried features on the farms the
      plain networks already audit).
      **Boreholes done 2026-12-25**: a working column per borehole for what
      it pumps, in the supply order of `groundwaterDay` (`boreholeReplay` the
      reference), within its capacity and its annual cap from 1 October (a
      second working column counts the water year; a calendar input marks
      1 October), GW and GWd as their sums, the depletion lag store Sd, Dep
      and Dd as compared formulas, and G, P, U and V reading them; alone,
      beside a river pump under each rule and beside a release rule, all
      audited on random networks with water pumped. No run series was needed
      as an input. Known difference, inside the tolerance: after a
      supplemental borehole tops the dam up the engine lets the dam supply the
      demand left itself, an ulp of the dam's volume from the formulas' plain
      MAX. A run saved before engine 1.57.0 (the boreholes' rules changed in
      1.8.0, 1.10.0 and 1.57.0) is not told apart and would show its
      differences in the comparison column.
      **River off-takes done 2026-12-26**: what they deliver into the unit
      (`offtake_in`), take from the flow leaving it (`offtake_out`) and seep
      back below it (`offtake_loss_return`) are input columns (settled
      between the units, as J is); `offtake_used` = MIN(what arrived, D) and
      `offtake_to_dam` are formula columns compared with the model's, what
      flows on and the demand left for the unit's own sources are working
      columns, the dam, river pump and boreholes read the demand left, and
      U = MAX(0, flow leaving − taken) + seepage back. Directed tests cover
      top-up and pass-on rules, alone and beside each supply rule, both
      release rules and boreholes; the random-network test audits farms with
      water used, into the dam, flowing on, taken, seeping back, beside a pump
      and beside boreholes. Still refused, by name: a farm with off-takes into
      it of which only some top up its dam (the share into the dam is the
      top-up rules' share of what arrived, which needs each rule's own volume,
      stored on the source unit; the plan reads only the farm's and the
      catchment's series, so carrying it means fetching the source farms'
      `transfer_rule@` series in the export worker and an input column for the
      top-up rules' delivery).
      **Demand objects done 2026-12-26**: each object's demand (the month's
      amount × its demand factor × its schedule, with the basic-needs
      floor), `basic_needs`, D with the objects, G shared by supply level
      (`supply_level_<n>_asks` and `_left` working columns), each object's
      supply, the crops' part, and T from each part's return share, all as
      formulas held to `runModel` in `verify/audit.test.ts` (a hand-built
      farm with four levels; every supported farm of 60 random networks).
      **Objects under a full allocation done 2026-12-26** (this entry had
      them as still refused): demand objects under a full allocation's
      demand factor are carried (the factor scales an object's demand before
      its own demand factor and the floor, planObjects `scale`, model.md
      §2.12a). Still refused, by name: such a run saved before engine
      1.70.0.
      Not covered: a run saved by an engine older than the supply ranks
      (1.64.0) or the per-category factors (1.45.0) is planned with today's
      rules for objects; such a run's model snapshot has no rank or part
      factor, so the result should be the same, but no test holds a saved
      old run to it.
      **River abstractions beside the dam done 2026-12-26, without pools**
      (crops or an object on its own river pump; model.md §2.7j;
      `riverColumns` in `packages/engine/src/verify/audit.ts`).
      **The rest of the river abstractions done later the same day:**
      (1) *Pools* are formulas: `river_pool@<key>` carried from row to row,
      with drawn, held and refill working columns, and ΔV in the balance
      residual. Still refused, by name (`AUDIT_RIVER_POOL_EVAPORATION`): a
      pool in a run saved before engine 1.86.0, which took evaporation off
      it. A run started from a snapshot is not a case: only the seasonal
      outlook and its review triggers resume one, and those members are not
      saved as runs.
      (2) *The property test* has a pass of its own that puts abstractions
      with pools on every audited farm with demand objects.
      (3) *`river_pump_limited@<key>`* is a formula column compared with the
      model's.
      (4) *Runs saved by older engines* were checked with a one-off script,
      not a committed test: engines 1.65.0, 1.66.0, 1.73.0 and 1.88.0 (from
      git history) ran random networks with river abstractions put on them,
      and today's plan agreed with every audited farm (about 2,700 farm-runs
      that took river water; 239 with pools, on 1.88.0). So no version gate
      beyond the pools' 1.86.0. Not run: the versions between those four.
      Unchanged beside them: a drought restriction rule, a crop supply table
      that splits the crops, another unit's dam supplying crops.
      It also
      takes gross demand, the effective rain used and the open-water
      evaporation depth as values (headed "From the run"). Durable fix:
      grow `farmAuditPlan` feature by feature (the checkWorkings replay is the
      reference for each), recompute gross demand from the crops
      sheet and the soil-water store from `rain_final` as `checkSoilWater`
      does, put the lake factor and the monthly A-pan on the Parameters sheet
      so the evaporation depth is a formula, and store the day's evaporation
      depth on the run so a daily A-pan series needs no refusal. Each step keeps the random-network
      test green. Trigger: the first licence-evidence run on a farm the
      workbook refuses, or a hydrologist asking for the demand side in it.
- [x] **Trace the runoff side** (2026-09-24): `/day` without `nodeId`
      traces the catchment (GR4J stores before/after, exchange, UH, natural
      flow, and the store balance with its residual; legacy runs list the
      [Flow data] columns). Column catalogues `GR4J_COLUMNS` /
      `LEGACY_RUNOFF_COLUMNS` in `verify/columns.ts` (ui.md, api.md).
- [x] **Per-store starting values on a run's first day** (engine 1.20.0,
      issue #67): the run's summary records each store after the warm-up
      (`summary.runoff.storesStartMm`, summing to `storageStartMm`, checked
      by the runoff self-check), and day one's catchment trace starts from
      them store by store. A run from before keeps the "–" and the total.
- [x] **Alert on a failed self-check in production** (2026-09-24):
      `executeRun` logs `{ event: "self_check_failed", projectId, runId,
      checks }` (check ids only), and `infra/alarms.tf` has a metric filter
      + alarm on the alerts SNS topic (plan-tested; not applied).
- [x] **Hydrologist persona review of the Self-checks panel and exports**
      (2026-09-27, #17). A persona draft (the `persona-hydrologist` point of
      view over the three seeded examples, run through the engine and the
      export builders), not the real hydrologist's sign-off. What a
      hydrologist checks first, and what it found:
      - *Mass balance closure*: answered. Residuals are float noise (whole-run
        ≤ 1e-10 m³, largest farm-day 2.3e-10 m³/day on Kleinberg), in the
        panel, the summary CSV and column V of every farm day. **Defect,
        fixed:** the panel's balance table and the CSV's equation row left
        out terms the residual counts (groundwater, other users, stream
        depletion, seepage lost, storage set; the CSV had no storage-set
        column at all), so a row with them didn't add up by eye. Both now
        show a column for each term the run has and name exactly those
        terms in the equation.
      - *Units*: every daily column carries its unit and FarmTemplate
        letter. **Defect, fixed:** the summary CSV wrote a dozen computed
        figures under raw engine keys with no unit (`kge`, `logEpsilonM3s`,
        `volumeErrorPct`, `runoffCoefficient`, `damEndM3` …); all are
        labelled now, with a test that no raw key is left in the
        calibration block.
      - *Storage bounds*: the self-check covers it, but a reader couldn't
        check it from the files: **fixed**, the summary's farm table has
        `Dam capacity (m³)` (from the run's own model) beside the dam's
        storage figures.
      - *EWR*: **gap, fixed:** the outlet EWR test on the observed record vs
        the simulated outflow (issue #4) was computed but silently dropped
        from the summary CSV (an object, skipped); it is now a block under
        Catchment, whole record then each water year. So were the
        calibration exclusions and the annual observed-vs-simulated volumes
        (arrays): both are written now.
      - *Gap-filling provenance*: answered (rain-source, rain treated as
        missing, accumulation and CHIRPS-factor blocks; the catchment daily
        CSV's rain-source and missing-day columns).
      - *Which run and engine*: the summary CSV says (and now names the
        runoff model); the panel now says which engine ran the checks. The
        daily CSVs still don't (next item).
      - *Wording*: the panel said "farm" where the workspace says "unit";
        it reads "unit" now (`checkLabel`), the CSV keeps the API's "farm".
      **Is the Excel audit workbook worth a day?** Yes, but not before the
      real hydrologist reads this: the checks show the model agrees with
      itself, and only a recompute in someone else's tool shows it agrees
      with its formulas. Note it also needs each farm day's *inputs* (rain,
      A-pan, crop areas and factors), which the farm daily CSV doesn't carry
      (it starts at gross demand), so the file can't be recomputed alone
      today. Trigger unchanged (above), plus the first run nominated as
      licence evidence.
- [x] **Say which run and engine made a daily CSV, inside the file**
      (2026-09-27, operator go-ahead the same day for a `#` line on every
      daily CSV): `daily.csv` and `farms.csv` lead with
      `# run=…; engine=…; runoff_model=…; created=…; period=…` (a farm's
      `daily.csv` also `dam_capacity_m3=`), after the legacy warning on a
      legacy run; values percent-encoded so a label can't break the line or
      start a formula (`backend/src/export/csv.ts` `runProvenanceComment`);
      `lib/export/dailyTable.ts` reads every leading `#` line; api.md § Export
      (`pandas.read_csv(…, comment='#')`). The farmer's own
      `…/farm/:nodeId/export.csv` carries no provenance line (since #124 it
      is the last year in whole m³, its columns named by the farm page in
      the reader's language): it serves the published figures, and the farm view carries no run label, only the publication
      and its engine version. Original entry: The
      farm and catchment daily CSVs (`daily.csv`, `farms.csv`) carry the run
      only in the file name, which is lost the moment the file is renamed or
      pasted into a workbook; the summary CSV has the full provenance. The
      durable fix: a leading `# run=<label>; engine=<version>;
      runoff_model=<m>; created=<iso>; period=<start>..<end>` line (plus
      `dam_capacity_m3=` for a farm), the same shape as the legacy-run line
      (audit H1), with `lib/export/dailyTable.ts` taught to take more than
      one `#` line and the DB tests and `e2e/tests/forecast.spec.ts` that
      read row 1 as the header updated. Not done in the review because it
      moves the header off row 1 for *every* file, which breaks a plain
      `pandas.read_csv` without `comment='#'`: the operator's call.
      Trigger: the operator (or the real hydrologist) confirms the `#` line
      is acceptable on every file, or the first client hand-off of daily
      CSVs.
- [x] **See every input series and how the model used it** (2026-09-24):
      the Data tab's Preview dialog joins every input series by day with
      rain used and its source, CHIRPS factor and corrected value, flow in
      m³/day, per-series flags and calibration exclusions (ui.md). Its e2e
      spec `e2e/tests/series-preview.spec.ts` passes (2026-09-24); the dialog
      is now near full-screen (`Dialog` `full` size).
- [x] **More columns in the Data tab downloads** (the original request that
      led to the self-checks; built for issue #66 once the operator confirmed
      the columns on #93, 2026-09-29, engine 1.27.0; docs/api.md § Export).
      `GET /series/:id/export.csv` wrote only `date` + the uploaded value. It
      now adds how the model used each series: for
      rainfall, the rain used that day after gap-filling, which source filled
      it (catchment / corrected CHIRPS / forecast) and the rain after the
      threshold; for CHIRPS, the day's bias factor and the corrected value;
      for flow, m³/day, the data-quality flags (negative, outlier, flat),
      whether the day is excluded from calibration, and the latest run's
      simulated outflow. Model-derived columns name the run they came from;
      without a run, raw values plus quality flags only.

## Farmer view (WP-2.6, #25)

Left out of the first build because the contract or an API doesn't carry it
yet; each lands with the work package named.

- [ ] **A phone-length estimate line for 320 × 640** (issue #521 round 5):
      with a restriction notice the supply card's heading now starts on the
      first screen at 360 × 740 (646 px English, 669 px Afrikaans), but at
      320 × 640 it starts at 687 / 755 px, a short scroll down: the estimate
      line alone is about 230 px there at 16 px, and its words are legal
      wording (docs/legal/disclaimer-review.md § 3), so layout can't take
      more without making it fine print. Durable fix: ask legal for a shorter
      phone wording (a new message through the i18n agents), then tighten
      `farm-view.spec.ts`'s 320 × 640 check from 1.25 screens to the fold.
      Trigger: the next disclaimer review with the client's counsel.

- [x] **"Next 14 days"** (ForecastCard) on the main and dam pages: built
      with WP-2.12 (`farm.forecast` when the published run is a forecast run).
- [x] **Afrikaans notice on the farm page**: `FarmView` carries both
      (`noticeEn`, `noticeAf`, no more `?lang`); the page shows the one in
      the language the reader chose, marked with its `lang`, or the other
      with "The WUA wrote this notice in English only" (design §7). The
      saved copy moved to `wm.farm.saved.v2` (a v1 copy is dropped).
- [x] **"Who can see my hydrological unit" by name** (design §10.2): done (91b8b833):
      `GET …/farm/:nodeId/access` lists people by name and role, never an
      email, and the card falls back to roles if it fails
      (`farm-view.spec.ts` checks it).
- [x] **The WUA's name** in "Contact [WUA]" lines (issue #74):
      `project.wua_name` (095_wua_name), set as **WUA name** on the Project
      page's details and carried as `project.wuaName` in `FarmView` and
      `FarmIndex`; the contact lines name it, and say "your WUA" without
      one. Not the team's name, which may be a consultancy's.
- [x] **"Email me when …"** links for the notice and a low dam: alert emails
      (WP-2.13); the farm view's alert card and every alert email link to
      `/account/alerts`. "Email me when it's ready" (a report) is still open.
- [x] **"Not available: the model's data starts on …"** (issue #74): the
      projection carries the run's first day (`dataFrom`; a row stored
      before it gets it from `catchment_view.runStart`), and "Compared with
      last season" names it. A copy saved on the phone before it still says
      the data doesn't reach back.
- [x] **e2e on the full stack**: `e2e/tests/farm-view.spec.ts` runs in CI's
      e2e shards against the farm API and the seeded publication (1ab1896b,
      de671eb2).

- [x] **A unit with demands on both its dam and the river: which side was
      short** (persona-farmer, round 4, 2026-10-02). Since engine 1.65.0
      (model.md §2.7j) a unit's crops or demand objects can each draw on a
      river abstraction beside its dam, and the farm page's "Short on N days
      …" line counted a short day "when your dam was down to its stop
      level" whenever the dam sat there, whichever side was short. Done in
      engine 1.111.0: every river abstraction publishes its unmet demand
      after any drought restriction (`river_short@<key>`; take + short = the
      cut demand, held by `checkWorkings` and a random-network invariant),
      the farm projection loads it beside `river_take@` and counts the dam
      side's and the river side's short days apart
      (`season.shortDaysRiver`, `shortDaysBoth`; `shortDaysAtStopLevel` now
      only the dam side's own), and the card gets the river reason ("…
      when the river or your pump couldn't give enough", both sides' counts,
      "Both were short on N days."; Afrikaans through the i18n agents). A
      view from an older run has no split and reads as before (ui.md §
      Farmer view).
- [ ] **A short day on the crops' share from another unit's dam is put
      down to this unit's dam** (engine-reviewer on PR #693, 2026-11-02;
      predates it). The farm projection's dam-side shortfall is what is
      left of the unit's shortfall once the river abstractions' unmet
      demand (`river_short@`) is taken off. On a unit whose crops take a
      share from another unit's dam (the crop supply table's remote share,
      `remote_dam_in`, model.md §2.7k), that remainder also holds the
      remote share's shortfall, so with this unit's dam at its stop level
      the farm page reads "when your dam was down to its stop level" for a
      day the other dam fell short. Durable fix: a per-side shortfall for
      the remote share (the engine publishes what the remote share was
      asked for after the restriction less what it got, an ENGINE_VERSION
      bump, as `river_short@` does for the river side), the projection
      takes it off the dam side's remainder, and the card gets a third
      reason ("… when the other dam couldn't give enough", through the
      i18n agents). Trigger: the client's first unit with a remote crop
      share and a dam of its own is published to its farmer.

## Afrikaans (WP-2.5)

Issue #49 (the translation turnaround) is closed: on 2026-09-26 every
farmer-facing string got Afrikaans, written by the `af-translator` agent and
reviewed by the `af-checker` agent ([ui.md § Language](./ui.md#language)).

The plumbing is built (catalogues, switch, `app_user.locale` /
`volume_unit`, locale-aware numbers; [ui.md § Language](./ui.md#language)).

- [ ] **A native speaker's look at row `2e3540b4`** (issue #521, 2026-10-11): the
      inbox warning on the two-step page, "Kodes word na {email} gestuur: hulle
      is nie veiliger as jou inkassie nie." The i18n-checker corrected the
      translator's "net so veilig soos", which softened the warning; confirm
      the corrected wording reads naturally. Do it with the catalogue review.
- [ ] **A native speaker's look at row `876212bd`** (issue #523 C6, 2026-10-12):
      the traced dam's credit under the farm map, "Damomtrek: nagetrek uit
      {dataset} ({source}), gewysig". The i18n-checker kept it but asked
      whether "nagetrek **van**" reads more naturally than "uit"; "gewysig"
      must stay (the licence asks for the modified note). Do it with the
      catalogue review.
- [ ] **A native speaker's look at row `c08acfa2`** (issue #641 round 6,
      2026-11-24): the Invitations page's `plan_limit` error, the
      catalogue's first word for a plan's seat, "redigeerderplek(ke)" for
      "editor seat(s)" and "plek" for a bare "seat". The i18n-checker kept
      it; later strings about seats should use the same words. Do it with
      the catalogue review.
- [x] **Translation turnaround.** All 607 rows of
      `docs/i18n/af-translation-sheet.md` (505 site messages, some with a
      row per plural form; 70 email strings; 8 glossary entries of three
      rows each) are in the three catalogues, through
      `pnpm gen:i18n:apply`; the sheet is empty. The plan's WP-2.5 e2e is
      `e2e/tests/language.spec.ts` (the sign-in page and the farm view in
      Afrikaans with `<html lang="af">`); the invite email is
      `backend/src/farms/invites.db.test.ts` (Afrikaans, `lang="af"`), the
      alert email `alerts-mailpit.spec.ts`.
- [x] **Afrikaans boards** at 360 px and an axe pass on every translated
      page in Afrikaans: `e2e/tests/lang-layout.spec.ts`, light and dark, all
      green.
- [ ] **A native speaker's review** (tracked in issue #90, where the
      client answers it; moved off #74 by the 2026-09-30 fact-check, so #74
      no longer carries it). The Afrikaans is machine-written and
      machine-checked. The client confirmed (2026-09-28, issue #90) that
      their native-speaker translator (roadmap Step 2 prerequisite 6) will
      review it, the #47 liability lines included
      ([legal/disclaimer-review.md § 3](./legal/disclaimer-review.md)),
      before the first farmers are invited in Afrikaans. They read the three
      catalogues (`frontend/src/lib/i18n/messages/af.ts`,
      `backend/src/mail/i18n/af.ts`, `frontend/src/lib/help/content.af.ts`,
      each with the English beside every entry) and corrects them in place.
      The checker's open questions, to look at first: "Advies" for the
      Advisory level, "redigeerders" for the WUA's editors, "Model: tekort"
      as the model band, the ordinal day (`9d963c34`, a bare number, since
      `Intl.PluralRules('af-ZA', ordinal)` only ever picks `other`), and
      the upstream/downstream sentence, reworded as a label list
      (`7f35d413`). Added 2026-09-27 from the landing, sign-up and legal
      passes: the hero slogan "Elke druppel in die opvanggebied word
      verreken" (`633902ad`, and its alt text `2f037a30`: change both
      together); "punte" or "persentasiepunte" for percentage points (four
      places, the farm pages' `a3e2d360` included: change all or none);
      "magtiging vir watergebruik" or "watergebruiksmagtiging" (`7a517563`,
      the share page; it will spread to the licensing pages);
      "voorbeeld-opvanggebied" hyphenated or as one word (catalogue-wide);
      "Regsinligting" for the Legal nav (`de7530aa`); and "Bevestig
      wagwoord" on sign-up beside "Herhaal nuwe wagwoord" on the account
      page (deliberate: the English differs). Added 2026-10-01 from the
      "Was this useful?" pass (issue #74): "bestuur" for the people who run
      a catchment's alerts (`6bfb93ee`), and "aftekening" for a sign-off in
      the terms' "What changed" line (`71f9b9a7`, matching the run's
      "afgeteken"). The specs read the words from
      the catalogues, so a correction needs no test change. Trigger: before
      Afrikaans-speaking farmers are invited.
- [x] **Not yet in the catalogue**: the `/share` page (`share/share.ts`,
      `share.*` keys, with the switch in its header; it still imports none
      of the workspace's code, `boundary.test.ts`), the notes list inside
      "Notes about your hydrological unit" (`NotesList` takes a `words` prop: English
      `notes/words.ts` for the workspace, `farm/notesWords.ts` from the
      catalogue), and the server errors a farmer can see: the API sends a
      stable `code` (`ERROR_CODES`, [api.md § Errors](./api.md#errors)) and
      `lib/i18n/apiError.ts` words it, or the status, from the catalogue;
      the server doesn't localise ([ui.md § Language](./ui.md#language)).
      The new keys are on the sheet. The bundle measured 927 KB (926.5)
      against the 925 KB ceiling after this: see the next item.
- [x] **Bundle ceiling.** The catalogue and switch add about 10 KB gzip to
      the total (the English catalogue is ~7 KB; each key also appears at its
      call site). The catalogue now loads only on the translated routes (the
      workspace never downloads its ~8 KB chunk; `/share` does, now it is
      translated), but the guard
      counts lazy chunks too, so the split costs ~2 KB of total: 932 KB
      before, 934 KB after, against main's 929 KB ceiling (largest chunk
      43 KB, at its ceiling). Fitting under 929 without a raise needs weight
      removed, not moved: the durable option is English-as-key messages
      (gettext style: the English sits at the call site and `af.ts` maps it,
      so no separate English catalogue ships, ~5–7 KB), which reworks the
      catalogue, the sheet and the tests; build-time key shortening saves
      ~3–4 KB at the cost of a custom Vite plugin. Otherwise the operator
      raises `BUDGET.totalCodeKb` with a change-log entry. Trigger: before
      this branch merges to main.
      **2026-09-26 (i18n follow-ups branch):** translating `/share`, the
      farm notes list and the server errors (~86 keys, the error-code
      helper) cost about 2 KB; merged with main (ceiling 940 KB) the total
      measures 938 KB, largest chunk 42 KB (at its ceiling).
      **2026-09-26 (issue #9): English-as-key landed.** Each message is its
      English at the call (`t('Your dam')`), `af.ts` is keyed by an 8-hex hash
      of it (and a context where the same English means two things), and no
      English catalogue ships; the sheet reads the messages from the source
      (`scripts/guards/i18n_extract.mjs`; [ui.md § Language](./ui.md#language)).
      Measured on main @ 1ded742 (gzip): total 969.8 → 968.4 KB (−1.4, not the
      5–7 estimated: the keys are gone, but the English now compresses in
      many small chunks instead of one 11 KB catalogue chunk); first loads
      farm page 97.9 → 91.8, farm list 79.4 → 71.5, sign-in 71.5 → 63.0,
      account 71.6 → 63.8, `/share` 74.3 → 65.7, sign-up 74.3 → 66.3 KB. The
      catalogue chunk is gone; the message code is a 1.3 KB chunk. Build-time
      key shortening is moot: there are no keys left to shorten (the ids ship
      only as af.ts keys, one per reviewed translation).
- [x] **Help drift tooling** from the plan: `pnpm gen:i18n:stamp <id>`
      (`scripts/guards/i18n_stamp.mjs`) re-stamps a glossary translation's
      `sourceHash` from the current English and rewrites the sheet;
      `pnpm check:i18n` lists what has no Afrikaans and any stale
      translation, and fails on a stale one ([ui.md §
      Language](./ui.md#language)).

## UI

- [x] **"Unit" wording, the smaller choices** (from #54; operator, #93).
      Should engine run warnings and API errors say "unit" in the
      workspace, should the xlsx summary sheets say "Unit summary", and
      should a new node default to "Unit N"? **Decided (operator,
      2026-10-01): yes, keep, yes. Done:** the engine's run warnings and
      save errors and the workspace API's errors say "unit" (engine 1.61.0,
      words only); a new node is `Unit N`; the xlsx Summary sheet keeps
      "Farm summary", since it is the summary CSV's block and the CSV is a
      contract (ui.md § the words). The first automatic run after the
      upgrade reads the reworded warnings as new, so a person publishes it
      once.
- [x] **`projects.spec.ts` › *fifty projects › fit the window…* fails on
      `main`** (tracked on #76; seen 2026-09-27, not caused by it; fails the same on a clean
      checkout): at 1440 px the page itself scrolls 25 px, where the list
      should scroll inside its card and the page not at all; under load the
      row's More-actions menu also misses `aria-expanded="true"`. **Done
      2026-09-28.** The menu: the list's late scroll event closed the menu
      its own opening had scrolled into view (#101). The height budget: the
      card measured what sits below it from the document's `scrollHeight`,
      which counts the empty window under a short list, so after a search
      narrowed the list and was cleared the card stayed at its 320 px floor
      with the window empty below; it now measures to the end of the page's
      `<main>` and observes `<main>` too (`routes/+page.svelte`; the spec
      clears a search and checks the card refills). The 25 px page scroll
      no longer reproduces at 1440 or 1280, idle or under full CPU load.
- [x] **Thousands separator style** (issue #76, 2026-09-27; D10): a narrow
      no-break space (U+202F) app-wide, the original ask: the workspace's
      `fmtNum`, the farm view, the landing page and the engine's messages
      all group through `engine/src/format.ts` ([ui.md § Number
      style](./ui.md#number-style)). Pasting commas still parses. The client
      or hydrologist may reverse it; it is one constant.
- [x] **Sparkline read-out is mouse-only** (found with the chart labels,
      2026-09-27; `charts/Sparkline.svelte`). Pointing reads out the month
      or day under the pointer ("Jul 0.40"); a screen reader gets every
      value through the accessible name, but a sighted keyboard user sees
      only the end labels and the marked peak or low. Durable fix: make the
      sparkline focusable with arrow keys stepping the read-out (a slider
      pattern, `aria-valuetext`), or a "Show the numbers" disclosure beside
      the Crops list and the Dams cards. Trigger: the next accessibility
      pass, or an accessibility-persona finding on it. **Done 2026-09-28**
      (#76): the slider. It lies over the line, takes focus with Tab, starts
      at the mark, and the arrows, Page Up/Down (a tenth of the line) and
      Home/End step the read-out and the dot (`keyStep` in
      `charts/sparkline.ts`), with the point in words as `aria-valuetext`. A
      mouse press doesn't focus it. ui-playbook § 3; `sparklines.spec.ts`.
- [x] **Five help diagrams scroll sideways at 1440** (2026-09-27, from the
      diagram labels work; done 2026-09-30). The help `Diagram` never draws text under
      9.5 px, so at column width the model pipeline, workflow, calibration
      loop, validation and rain-sources diagrams scroll a little sideways
      instead of shrinking (measured: the pipeline 53 px at 1440; at 1280 all
      five, 40 to 213 px). Redrawn, text floor kept: every diagram is at most
      660 units wide, which fits the 582 px column at 1280 (the pipeline top
      to bottom, the workflow in two rows, the other three tighter).
      `help/diagrams/width.test.ts` holds the width, and
      `diagram-labels.spec.ts` checks none scrolls at 1440 or 1280 (ui.md §
      Help).
- [x] **Deleting a scenario's released base run sometimes answers 404**
      (issue #77, found 2026-09-28, fixed 2026-09-28): the scenarios e2e
      failed ~1 in 15. The cause was in the browser, not RLS (an editor's
      `model_run_delete` policy never used `app_run_kept`): the Runs tab reads
      its list as it opens, and when the delete answered before that read, the
      older list arrived last, put the run back and opened it, and the run's
      `GET` answered "not found". The page and the Runs tab now count their
      changes to the run list and read it again when a list read before a
      change answers after it (`runs.spec.ts` holds the read past the delete
      to pin it). The server's kept rule is now one definition
      (`RUN_KEPT_SQL` calls `app_run_kept`); the route locks the run, answers
      `404` only for a run that isn't there and `409` for a delete RLS refuses;
      the Runs tab words a run that's gone instead of showing "not found", and
      a delete of a run already gone just removes it from the list.
- [x] **"Sign out everywhere" button** (2026-09-24): the header's account
      menu has *Sign out* and *Sign out everywhere*.
- [x] **Account page and password change while signed in** (WP-1.9, issue
      #5): the menu's *Account* link opens `/account` (display name, email
      and confirmation status, change password); `PATCH /auth/me` and
      `POST /auth/change-password` (docs/api.md § Auth).
- [x] **Dam figures in the run summary** (issue #55, done 2026-09-26; from
      #17, [ui.md § Summary](./ui.md#summary)). Engine 1.2.0 puts each dam's
      end-of-run storage, the storage 30 days before, the lowest in the last
      year (value and first day) and the days at the minimum level in
      `FarmSummary` (`damEndM3`, `damAgoM3`, `damLowM3`, `damLowDate`,
      `damDaysAtMin`). The Summary's Dams today card and the Network's colour
      by dam level and *Dam at end of run* read them, and fetch the daily `dam_storage`
      series only for a run from before 1.2.0. The Dams page still fetches
      every dam's series, because its sparklines and storage chart draw them.
- [x] **Exports carry unrounded values** now that the engine doesn't round.
      Decided (step-1 roadmap D11): CSV keeps full precision; the workbook
      keeps full values with per-unit display formats (api.md § Number
      formats).
- [x] **Small flows read 0.000; the FDC table was in no export; download
      names used the UTC date** (issue #45, done 2026-09-26): `fmtQty`
      (two significant figures below what the fixed decimals show), the
      engine's `fdcPercentileTable` in the summary CSV, the workbook and the
      report, and `project.time_zone` (058) dating every download.
- [x] **Other server-side "today"s are still UTC's** (found with issue #45;
      fixed 2026-09-26). Every day the server counts or writes for a person
      is now the calendar day in the project's time zone
      (`projects/timeZone.ts` `localDate`; SQL through `app_time_zone`,
      059_local_day): the alert evaluator's `today` and a forecast's
      `madeOn` (`alerts/evaluate.ts`), the 06:00 digest and the daily cap
      (`app_alert_claim` / `app_alert_claim_digest` now take the worker's
      clock and work out each delivery's 06:00 from its project's zone, so
      the evaluator, the cap and the digest agree on one local day), feed
      health (`feeds/health.ts`: `checked`, `since` and staleness), the
      portfolio (each row carries its own `timeZone` and `today`; the
      team-wide `today` is gone), the farm view's `stale` and its forecast's
      `madeOn` (stored at publish), and the dates in server-written text:
      a publication's `citedBy` name, the auto-publish note, a restore's
      reason, the allocation re-import refusal, the not-reproducible
      message and an unlabelled run's name in the report email. Kept UTC
      on purpose: `feeds/fetch.ts` `utcToday`, the fetch plumbing's clock
      (which days to ask for, the newest a source can have), since CHIRPS
      days are UTC days and UTC's today is never after a DWS (South
      African) day; the sources' own dates, never shifted; the account's
      `my-data_<date>.json`, which belongs to no project
      (`DEFAULT_TIME_ZONE`) until users have a zone of their own.
      Publications made before this keep the UTC `madeOn` they stored.
- [x] **FarmDay help diagram is behind the engine** (fixed 2026-09-25):
      `components/help/diagrams/FarmDay.svelte` now draws rain on the dam,
      open-water evaporation and seepage to the river below the wall, and its
      `aria-label` says so.
- [x] **Reporting window picker: move the re-windowing into the engine**
      (issue #44, [ui.md § Reporting window](./ui.md#report-window); done
      2026-09). `analyseSeason`'s recompute is now the engine's
      `curtailmentOverWindow(run, window)` / `prepareCurtailment`
      (`views/farmProjection.ts`): farms, other water users and EWR sites
      over any window of a saved run, the EWR site binding each farm's
      charge included, recomputed from the stored flows. The farmer
      projection's season and the Runs tab share it; the frontend's
      mirrors of `otherUserCurtailment` and the consumptive share are gone
      from `runs/windowedCurtailment.ts`, and the binding-site column is
      back for every window. A view over a saved run, so no
      `ENGINE_VERSION` bump; `curtailmentOverWindow.test.ts` checks it
      against `runModel` on seeded networks.
- [x] **Human-impact tables sat inside the Summary with no menu entry, and
      Other water users was shown twice** (hydrologist persona, issue #51;
      done 2026-09-29, issue #137). They are **Other uses** on Units &
      supply (`#res-other-uses`, a `supplyNav` entry when the run has any),
      the Summary ends with a line naming what the run has and linking
      there (`runs/humanImpacts.ts` `otherUsesLink`), and the page keeps one
      copy of Other water users: the curtailment table's, which gained the
      % of demand supplied (`usersTableOnSupply` draws the other table only
      for a run whose curtailment doesn't list them). The printable report
      keeps the tables under its summary. Pinned by `land-cover.spec.ts`,
      `demand-objects.spec.ts`, `demand-object-schedule.spec.ts`,
      `other-users.spec.ts`; `humanImpacts.test.ts`, `supply.test.ts`.
- [x] **The water balance by water year was reachable only under Dig deeper
      › Self-checks** (hydrologist persona, issue #51; done 2026-09-29,
      issue #137). It is a *Water balance* section in Model quality
      (`#res-water-balance`, `runs/WaterBalanceTable.svelte`, the component
      the self-checks used), and the self-checks link to it; the printable
      report keeps it under the checks. `self-checks.spec.ts` and
      `runs.spec.ts` pin it.
- [x] **The same water balance by water year in two places, and the
      catchment's in a third** (issue #175's overlap check, 2026-09-29; the
      UI half done 2026-09-30, the choice of table still open, below).
      Model quality's *Water balance* (`#res-water-balance`, issue #137) and
      Dig deeper › Self-checks both draw the per-unit column-V balance by
      water year (`runs/WaterBalanceTable.svelte`, `runs/checks.ts`
      `BALANCE_COLUMNS`, Mm³), and River & reserve's Water account
      (`reliability/WaterAccountPanel.svelte`, `reliability.ts`
      `ACCOUNT_LINES`, m³) draws the catchment's for the same water years.
      About ten of the self-check's thirteen terms are the account's too
      (rain on dams, groundwater, transfers, consumptive use, other users,
      dam evaporation, seepage lost, stream depletion, off-take losses,
      outflow, change in storage, residual); the self-check starts from unit
      runoff (after land cover and flow shares) where the account starts
      from natural flow and lists land cover and unallocated flow as outs,
      and only the self-check has rain (mm), the runoff coefficient and
      start and end storage.
      **Durable fix:** one client-facing balance. Either the Water account
      gains rain (mm), the runoff coefficient, start and end storage and an
      **m³ / Mm³** switch, and Model quality's Water balance becomes a link
      to it; or the Water balance section stays the client's table and the
      account links to it. Either way the Self-checks panel shrinks to the
      closure check (each water year's residual, pass or fail) with a link,
      and the summary CSV and `.xlsx` export keep both tables. Pin the
      surviving table's rendered lines with an e2e spec first, and update
      ui.md § Water account, § Self-checks and the help articles. The
      surviving table also gets the playbook's "Show all N" fold: on a
      30-water-year run the Water balance table scrolls inside its 70vh box
      and sideways at 1440.
      **Who:** operator (which table is the client's; asked on
      [#93](https://github.com/jaredhoward-dev/project-water-management/issues/93)).
      **Trigger:** the next change to the Water account, the Water balance
      section or the Self-checks panel, or a client asking for the table.
      **Done (2026-09-30), the part that doesn't wait on that choice:** on
      Runs & results the Self-checks panel is now only the closure check
      (one line: the balance closes in every water year and the whole run,
      or the years that don't with their residuals; `runs/checks.ts`
      `balanceClosure`) and a link to the table; the Water balance and the
      Water account link to each other for the same run, each saying what
      the other adds, instead of one repeating the other
      (`self-checks.spec.ts` follows both links and Back). The printable
      report still draws the table under its self-checks, its only copy
      there.
      - [ ] **Still open: which table is the client's** (operator). Then
            either the Water account gains rain (mm), the runoff
            coefficient, start and end storage and an m³ / Mm³ switch and
            Model quality's Water balance becomes a link, or the account
            becomes the link; the report prints the chosen one, and the
            summary CSV and `.xlsx` keep both. Trigger unchanged.

## Roles and what each member sees

Today the workspace shows the same seven tabs to everyone. Owners and team
admins see and change everything, which is right. Everyone else sees every
modeller tab too: a viewer gets Network, Crops, Transfers, Data and Settings
& calibration read-only, under a "View only" note (`routes/projects/[id]/+page.svelte`).
Roles are `viewer` / `editor` / `owner` per project, and team `member`
(→ editor) / `admin` (→ owner) (data-model.md § Roles, § Teams).

Already planned, so not repeated here: the **`farmer`** role, with its own
phone view at `/farm/:id` and farm-scoped RLS, which redirects a farmer away
from the workspace entirely (roadmap step 2, WP-2.1 onward). Also planned:
read-only **share links** for regulators, viewers opening on the published
run, and help entries tagged by `audience`, all in step 2.

Open gaps:

- [x] **Read-only team role** (2026-09-24): team `viewer` → project
      `viewer` (migration 008). `app_project_role()` maps each team role
      explicitly (unknown grants nothing); creating or moving a project
      into a team needs team member or admin; a viewer's copy is personal
      (data-model.md § Teams, ui.md § Teams).
- [x] **Tabs by role** (2026-09-26, issue #6; ui.md § Tabs by role). Viewers
      were shown tabs they can't act on and mostly don't need. One pure
      function, `visibleTabs(role, prefs)` (`lib/workspace/tabs.ts`), that
      the tab strip and the Overview checklist (whose steps link to tabs) both use:
      - owner and editor: every tab, as now;
      - viewer: Overview and Runs & results, plus Data (charts and
        downloads); the model tabs (Network, Crops, Transfers, Settings &
        calibration) sit behind a "Show model inputs" toggle. History (the
        change log of those inputs) sits there too.

      Still a question for the client: should viewers see the model inputs
      by default? Built as "no", in one constant
      (`VIEWER_SEES_MODEL_INPUTS_BY_DEFAULT`).

      **This is presentation, not access control.** RLS still lets a viewer
      read every input, so a deep link (`?tab=settings`) keeps working, and
      nothing gets hidden "for privacy" this way. Data a role must not see
      needs RLS, as the farmer role has.
- [x] **Members choose their own tabs.** Let each user hide tabs they don't
      use (within what their role can see), with a "Reset to default" option.
      Overview can't be hidden. A hidden tab still opens from a deep link, and
      a "Hidden tabs (2)" menu brings it back. *Built (issue #17, 2026-09-27):*
      the **Choose sections** / "Hidden (n)" menu in the sidebar
      (`workspace/SectionsMenu.svelte`, ui.md § Tabs by role), stored per
      account in `user_preferences` (083), not an `app_user.preferences`
      column: `app_user`'s SELECT policy lets co-members read each other's
      rows, and this table is own-row only. WP-1.26's unit preferences join
      that document as a key.

Tests (tabs by role, built: `lib/workspace/tabs.test.ts`,
`e2e/tests/tabs-by-role.spec.ts`; members' own tabs, built:
`tabs.test.ts`, `backend/src/auth/preferences.db.test.ts`,
`e2e/tests/own-sections.spec.ts`): unit tests for `visibleTabs` across role ×
preference, including an owner who can't lose Overview. An e2e test that a
viewer sees the short tab set, turns on "Show model inputs", and opens a
deep link to a hidden tab. Route-auth is unchanged. Docs: ui.md (the tabs
table), data-model.md § Teams, api.md (team roles, `preferences`).

**Ask the client:** which people at the WUA and the client need which role,
and whether viewers should see model inputs by default. **Trigger:** before
the first non-modeller user is invited (WUA staff, a client reviewer), and
with WP-2.1 at the latest, so the farmer role lands alongside a team viewer
role and not before it.

- [x] **Adding someone by email told the adder whether they have an
      account, and added a verified account without asking it** (issue #51,
      adversary finding 3; done 2026-09-29, issue #136). Every add by email
      (`POST /projects/:id/members`, `/farmers`, `/farmers/bulk`, `POST
      /teams/:id/members`) is an invite, answered `201 { invited: true,
      invite }` / bulk `'invited'` whether or not the address has an
      account, and a verified account joins only when its holder accepts on
      `/account/invitations` (`GET /me/invites`, `POST
      /me/invites/:id/accept`, `DELETE /me/invites/:id`;
      `109_invite_accept.sql`). The members and farmers lists show nobody
      before they accept, and a decline reaches the owner's History as
      `invite.declined` with the masked address only. An existing farmer's
      bulk rows still add farms at once (`'added'`): they are on the list
      already. The daily cap (`101_invite_throttle.sql`) stays. Tests:
      `auth/account-tokens.security.db.test.ts` (unknown, unconfirmed and
      verified addresses get the same answer and row, with a positive
      control), `invites/invites.db.test.ts`, `sharing.spec.ts`.
- [x] **An invite outlives its sender's right to send it** (review of
      issue #136, 2026-09-29). `invite` RLS checks owner/admin only when the
      invite is written, so if the owner who sent it is removed or demoted
      before it is accepted, the invitee still joins with the invited role
      (`owner` included), through the invitations page or, as before #136,
      a sign-up or confirmation link. **Durable fix:** in 109's functions
      and `app_accept_invites`, accept (and list) an invite only while its
      `invited_by` still holds owner on the project (directly or as team
      admin) or admin on the team, or delete a person's sent invites when
      they lose that role (a trigger on `project_member`/`team_member`),
      with a DB test for each path. **Trigger:** before a catchment has more
      than one owner outside the operator's own team.
      **Done** (155_invite_sender_role.sql): every function that lists,
      describes or accepts an invite checks its sender at that moment
      (`app_invite_sender_holds`), chosen over a role-change trigger because
      it fails closed on every way a role is lost; owners see a lapsed invite
      flagged (`senderLapsed`) to re-send or revoke. Tests:
      `invites/invites.db.test.ts`, `farms/invites.db.test.ts`.
      A lapsed invite revives if its sender regains the role: **accepted
      (operator, 2026-10-01)**, since they could re-send it anyway
      (security.md § Invites).

## Features left half-way

- [x] **Make the model causal, then run forecast mode once** (engine-audit.md
      K1, found building WP-2.12, 2026-09-26; done in engine 1.28.0, issue
      #67). Every record-wide figure (GR4J's cycled warm-up, the land-cover
      Q75, the Reserve's natural curves and the months it assesses, a full
      allocation's yearly factor) reads only the days before a forecast tail
      (`forecastTail.ts`), so a run with the tail has the same series as the run without it on every shared day, to the bit, and `runForecastChecked` takes
      every series from it with no splice (model.md §2.4f). It still runs the
      history twice: the summaries cover their whole run and the self-checks
      recompute them from the series, so windowing them to the history would
      touch every summary and every check, for no change in a figure. A
      snapshot at `forecastFrom` would make the second run cover the tail
      only (same series, less time); trigger: forecast runs' time showing up
      in the job queue's budget.
- [x] **Scheduled forecast runs** (WP-2.12 → WP-2.11 hand-off, 2026-09-26;
      [architecture.md § Background work](./architecture.md)). A forecast
      feed's (CHIRPS-GEFS) merge that changes days queues a `rerun` job with
      `trigger: 'forecast'` (`series/newData.ts` `queueForecastFor` →
      `runs/autoRun.ts` `enqueueForecastRun`, dedupe key `forecast`, the
      re-run's debounce), only while `settings.autoRun.enabled` (the same
      opt-in as the re-run: a scheduled forecast run is an automatic run).
      The job runs `executeRun(db, id, forecastRunLabel, 'forecast')` then
      `trimRuns` (one unkept forecast run kept), is never auto-published, and
      does nothing when the observed rain has overtaken the issue. Tests:
      `runs/autoRun.db.test.ts` § scheduled forecast runs.
- [x] **Dam storage (WP-3.5, engine 0.35.0): what the first slice left.**
      Done: every item below is struck through (sediment, the curve op, the
      transfer room, the self-checks table, the lake-factor presets); the
      sediment rate's value waits on the hydrologist under #90.
      Built: survey curves, releases, monthly lake factors, seepage
      destination (model.md §2.7a "Dam geometry, losses and releases").
      Still open:
      - ~~*Capacity loss to sediment*~~: done (engine 1.30.0, issue #67,
        migration 110, model.md §2.7g): `damSurveyDate` and
        `damSedimentPctPerYear`, linear both ways from the survey; dead
        storage, the curve's volumes and the dam-level triggers scale with
        the capacity. Pending the hydrologist (#90).
      - ~~*The survey curve as a scenario op*~~: done (engine 1.20.0, issue
        #67): `damCurve` is in `NODE_SET_FIELDS.farm`, the "Add a change"
        form takes pasted rows (`curve` ValueSpec reusing `parseDamCurve`),
        and override mode records a table edit of the curve, after the
        capacity op when the dam is raised with it (scenarios.md § Dam
        capacity).
      - ~~*Transfer room ignores today's release*~~: done (engine 1.29.0,
        issue #67): the room counts a fixed release's floor, the release
        with no inflow and nothing transferred in (`fixedReleaseFloor`,
        model.md §2.6); from engine 1.70.0 its MIN(amount, outlet) in full
        (`fixedReleaseRoom`, issue #90 Q26). A pass-inflow release stays uncounted: it is at most
        the day's inflow, which the room doesn't count either, and both are
        only known after the transfers are settled.
      - ~~*Self-checks water-balance table*~~: done (76f24440): optional
        columns for groundwater, storage set, other use, depletion and
        seepage lost, shown only when a run has them; a release joins the
        outflow, so it needs no column.
      - ~~*Monthly lake-factor presets*~~: done (engine 1.49.0, model.md
        §2.7a item 4): `LAKE_FACTOR_PRESETS`
        (`packages/engine/src/evaporation/lakeFactorPresets.ts`), flat 0.75
        and the WR90 monthly lake factors converted to A-pan at the
        project's A-pan (WR90's or Taljaard 2023's pan equation), filled from
        Settings with a recorded source note (`lakeEvapFactorSource`, shown
        in run comparison and the report). Which one the client's catchment
        takes is in § Hydrologist.

- [x] **The Sandspruit example fails `catchments.test.ts` on main** (fixed:
      the test passes, 15/15, 2026-09-27) (seen
      2026-09-25 on origin/main at 9590fa1, before the scenario merge): engine
      0.28.0's forecast-rain warning (3ae50b9) fires on the example's last 10
      days (2025-01-01 … 2025-01-10), which the test's expected-warnings list
      doesn't include. Either the example's rain source for those days is
      wrong, or the list needs the new warning with a reason. Owner: the
      forecast-rain change.


- **Assurance of supply, stress classes and the water account** (roadmap
  WP-3.4, engine 0.32.0, 2026-09-26; [model.md §2.11a–b](./model.md)).
  Built: `network/reliability.ts` → `RunSummary.supplyAssurance`, the Runs
  tab's two panels, the three summary-CSV blocks,
  `settings.assuranceAnnualThreshold`, `checkReliability` and
  `checkWaterAccount` in the soak. Left open:
  - [ ] **The hydrologist signs off the definitions** (pending, decided from
        the persona review): demand days, not all days, for the time-based
        measure; complete water years only for the annual one (part years stopped
        counting in engine 1.11.0, model.md §2.11a); the stress-class
        thresholds as they stand; seepage as a memo rather than an out
        term. Trigger: the hydrologist's first review of a licensing run.
  - [x] **Dam releases in the water account** (done, engine 0.35.0: a memo
        column, `damReleaseM3`, since a release joins the river) once WP-3.5 lands: a release
        that leaves the network is an out term; one that stays is already in
        the outflow. Owner: WP-3.5.
  - [x] **EWR required vs met from the Reserve rule tables** (§2.9c) and
        WP-3.7's Desktop tables: done, engine 1.3.0 (issue #64). With
        `settings.ewrChargeSource: 'ruleTable'` the account's requirement
        at a site with a table is the table's (rows say `ewrSource:
        'ruleTable'`), the same choice as the charge; the pragmatic EWR
        stays the default, pending the hydrologist.
  - [x] **Where else the metrics show** (done, issue #70): the printable
        report's **Assurance of supply** section, the farm view's share of
        each month's need received with its stress class in plain words, and
        the compare and scenario views' per-farm table with the change B − A
        (`compare/AssuranceDeltaTable.svelte`). The farm view shows stress
        months only, not the reliability measures, which are over the
        modeller's report window rather than the farmer's season.
  - [x] **Bundle budget** (superseded by later ceiling moves; now 994 KB,
        19f02741 then the 2026-09-27 raise): the build was 829 KB against the 821 KB ceiling
        (both panels are lazy; the growth is the engine module in every
        runModel chunk, the help entries and the Settings field). The
        coordinator raises the ceiling at merge or trims elsewhere.


- **Reproducible inputs and cited runs** (roadmap WP-3.1, prerequisite of
  scenarios #18, 2026-09-25; [data-model.md § Stored run inputs](./data-model.md#stored-run-inputs-021_series_blobsql)).
  Built: engine `canonicalJson` / `seriesDigest`, `021_series_blob.sql`
  (`series_blob`, `run_input_series`, the GC trigger, `model_run_cited`),
  `executeRun` storing inputs, `loadRunInput` (byte-identical round trip on
  the three examples), the run-input route for uncertainty bands using it.
  Left open:
  - [x] **Scenarios add the first "cited" clause** (WP-3.2, 024_scenarios,
        2026-09-25): `model_run_cited` is `EXISTS (SELECT 1 FROM scenario s
        WHERE s.base_run_id = p_run)`, with a `NO ACTION` key (checked at the
        end of the statement, so a project delete still cascades); the unpin
        and delete routes answer `409 this run is cited by scenario "…"`;
        cited runs don't count against `PINNED_RUNS_PER_PROJECT_MAX`.
  - [x] **`GET …/runs/:runId/reproduce`**, `RunMeta.reproducible` and the
        Runs tab's **Check reproduction** action (2026-09-26,
        `backend/src/runs/reproduce.ts`, `runs/ReproducePanel.svelte`; api.md
        § Runs, ui.md). The answer is `identical`, `differs` (up to 50
        differences: summary paths, series with days, first date and largest
        difference), `not_reproducible`, `inconsistent` or `failed`. The list
        tags the exception, **Inputs not stored**, rather than badging every
        run "Reproducible"; the "Cited" lock is the existing **Published** /
        **Scenario base** tags without a ✕ (pending the hydrologist).
  - [x] **Withdrawing a nomination (un-nominate)**. Done in
        `098_nomination_withdrawal` (issue #73): an append-only history row
        with no run and a required reason (`run_id`, `runoff_model` and
        `engine_version` NULL together), stamped by `run_nomination_stamp`,
        allowed only while a run is nominated; `POST …/evidence/withdraw`
        and the Evidence panel's **Withdraw the nomination…**; shown as
        "Withdrawn on … by …" in the Runs tab's history and evidence line,
        compare and the summary CSV. The guard (035) is unchanged: the
        project stays undeletable. Tests: `runs/evidence.db.test.ts`
        ("withdrawing the nomination"), the unit tests of both `evidence.ts`
        and `export/run-tables.ts`, e2e `evidence.spec.ts`.
  - [x] **WP-2.3's publication-history trim skips cited runs' publications**
        (024_scenarios, 2026-09-25): `run_publication_cap` keeps, beyond the
        newest 12, every publication whose run a scenario is based on, so
        the base keeps its "published" record. (A publication is itself a
        citation since 022, so "cited" here means cited by something else;
        evidence packs and assessments add their clause the same way.)

- **Scenarios** (issue #18, WP-3.2, 2026-09-25;
  [scenarios.md](./scenarios.md)). Built: the engine part,
  `packages/engine/src/scenario/` (`applyScenario`, `classifyOp`,
  `classifyScenario`, `validateScenarioOps`), with the invariant and
  no-silent-change fuzz; the backend, data model and API
  (`024_scenarios.sql`, `backend/src/scenarios/`, `executeScenarioRun`,
  rebase, the scenario per side in compare) and the frontend API client
  (`api.scenarios`). Left open:
  - [x] **The Scenarios tab** (stage D, 2026-09-26;
        [ui.md § Scenarios](./ui.md#scenarios-tabscenarios)): the list and
        its empty state, the editor that records every op with undo, the
        "Based on run X" banner and the red "Baseline assumptions changed"
        callout, rebase with a dry-run check, the scenario-vs-base
        comparison and the compare page's Scenario overrides section
        (reusing the #8 overlay), the Runs tab's **Scenario** and
        **Scenario base** tags (no ✕ on a cited base), e2e
        (`e2e/tests/scenarios.spec.ts`: a 20 % dam raise run and compared)
        and axe in light, dark and on a phone.
  - [x] **Override mode for the Network, Crops and Transfers editors**
        (roadmap WP-3.2 *Frontend*, 2026-09-26; [scenarios.md § UI](./scenarios.md#ui),
        [ui.md § Scenarios](./ui.md#scenarios-tabscenarios)). **Edit in the
        model tables** opens the three tabs, unchanged, on their own
        `ModelEditor` loaded with the scenario's model
        (`scenarios/OverrideEditor.svelte`, its own chunk), under a banner
        saying it is the scenario, not the catchment. **Record** diffs the
        edits into ops (`scenarios/overrideDiff.ts` `diffModel`): node fields
        → `node.set`, crop areas → `cropArea.set`, new and removed nodes,
        crops, transfers, land cover and boreholes → their ops, each through
        the form's check (`ops.ts` `checkOp`, split out of `buildOp`), the
        list re-applied to prove it gives back the edited model. Edits no op
        can express are named and block recording (a node's kind, the outlet
        moved); crop edits and removals, moves and inserts record since the
        later ops below (engine 1.35.0), demand objects since engine 1.45.0.
        The shared editors weren't changed, so no pinning e2e was needed;
        e2e covers override mode in `scenarios.spec.ts`.
  - [x] **Names of nodes a rebase dropped are lost on reload** (2026-09-26,
        `047_scenario_op_names`, `backend/src/scenarios/names.ts`): the
        server keeps `op_names`, `{ id, name }` for every node and crop the
        ops name, from the base run's snapshot on create, on a PATCH of the
        ops and on a rebase, keeping a name a later base no longer has while
        an op still names it (047 backfilled existing scenarios from their
        base). The editor names from `Scenario.opNames`, and the in-memory
        `seenNames` is gone. Tests: `names.test.ts`, the rebase case in
        `scenarios.db.test.ts`, and the rebase e2e reloads.
  - [x] **One home for the model's save rules** (2026-09-25): the rules are
        the engine's `modelRuleIssues` (`packages/engine/src/modelRules.ts`);
        `scenario/structure.ts` and `modelProblems` both call it, and a fuzz
        test checks a scenario applied to a valid model always passes them.
  - [x] **EWR rule table op** (`ewrRule.set`, engine ≥ 1.6.0, issue #64,
        WP-3.7): sets or replaces a site's Reserve rule table, checked with
        Settings' own checks, always a baseline assumption (applications
        included: shown in red, not refused), in the scenario form with the
        Settings tab's table editor and described with its confidence line
        ([scenarios.md § Reserve rule tables](./scenarios.md)).
  - [x] **Later ops** (engine 1.35.0, issue #73): `allocation.set` and
        `allocation.remove` (a registered volume set, replaced or removed by
        id; the proposal on the applicant's own unit), `ewrRule.remove`
        (always a baseline assumption), `node.move` and `node.insert` (the
        network stays one tree with one outlet: the model rules refuse a
        loop, an insert only re-points nodes draining where it drains),
        `crop.set` and `crop.remove` (the proposal only on a crop the
        scenario added), `landCover.set`. In the "Add a change" form, and
        override mode records crop edits and removals, moves, inserts and
        land cover edited in place instead of blocking them. Hidden
        registered volumes answer as free ids in an application (the mask),
        and run comparison now lists a volume's storage, months and maximum
        rate, and a land-cover patch's area and cover on their own
        ([scenarios.md § Op catalogue](./scenarios.md#op-catalogue)).
        Left open:
        - [x] **A transfer rule that moves nothing relaxes its siblings'
              reserve** (done in #240, engine 1.36.0: [engine-audit.md
              N6](./engine-audit.md#findings), erratum ER-11; found
              reviewing #73; `network/simulate.ts` ~726,
              `freeBy[tr.from]`): a rule active in a month at max rate 0 (a
              listed month at rate 0), or any rule with a lower reserve at
              the same priority, counts in the free water above each rule's
              reserve, so two 50 %-reserve rules from a full 1000 m³ dam move
              800 m³ with a 0 %-reserve rate-0 rule beside them (the dam ends
              at 200 m³, below both reserves) and 500 m³ without it. Durable
              fix: free water per rule from its own reserve, and a rule with
              no rate this month not active; an engine-audit entry, a
              version bump and an invariant. Trigger: the hydrologist's
              review of transfers, or any project with two rules from one
              dam at different reserves.
        - [x] **Scenario fuzz with allocation modes** (done in #73):
              `scenario.invariants.test.ts` runs `checkAll` on random
              scenarios over bases under a cap or a full allocation, so a
              scenario's volumes reach the allocation self-check.

- **Printable catchment report** (issue #19, WP-2.15 Phase A, 2026-09-25;
  [ui.md § Report](./ui.md#report)). Built: the print route
  `/projects/:id/report?run=`, the Runs tab's **Report** button, A4 print
  CSS, charts at 2 device pixels per CSS pixel, the `data-report-ready`
  signal, e2e (`e2e/tests/report.spec.ts`) including `page.pdf()`. Left open:
  - [x] **Phase B, server-side PDFs**: built (issue #26); what is left is
        under § Server-side reports. The plan was a `report_render` job in headless
        Chromium, S3 / MinIO, a single-use render token). Trigger: decision
        D9, when someone asks for emailed or scheduled reports. The job queue
        (WP-2.8) is in place; the route and `data-report-ready` are what it
        would open and wait on.
  - [x] **Publication sections** (done, issue #70): the cover's published-by
        line and restriction notice (WP-2.3), **Changes since the previous
        publication** (WP-2.4), both from `GET …/runs/:runId/publication`,
        and the Overview published card's **Report** link.
  - [x] **The licensing evidence pack's sections and uncertainty display**
        (#15: designed in [design/evidence-report.md](./design/evidence-report.md)).
        Built (issue #71): WP-2.15 Phase C, the report route's evidence mode
        ([ui.md § Report](./ui.md#report)), and the issued pack on top of it
        ([§ Evidence report](#evidence-report-issue-71)). What's left of it
        is listed there.
  - [ ] **Firefox print check.** The acceptance asks for a clean A4 PDF from
        Chromium and Firefox; e2e runs Chromium only, so print the largest
        example from Firefox by hand before calling Phase A accepted. Firefox
        has no CSS page-margin boxes, so its print has no running footer
        (issue #70 moved the footer into the page's CSS); check the rest.
        Owner: the operator, by hand.
  - [x] **Farmer access test** (done, issue #70): `report.spec.ts` checks a
        farmer gets 403 from the run and its publication and is sent to their
        farm page.

- **Data feeds** (issue #10 part 2, WP-2.10, 2026-09-25;
  [architecture.md § Data feeds](./architecture.md#data-feeds)). Built:
  CHIRPS, CHIRPS-GEFS and DWS parsers on synthetic fixtures, `018_feeds`,
  the jobs, the routes, Settings → Data feeds, the fetcher Lambda and its
  queues (plan only). Left open:
  - [ ] **DWS is unverified against the live site** (on #62's first-deploy list; the check itself is #92). It answers HTTP 403 to
        our (non-South-African) network, so the parser follows the request two
        open-source clients make (RivRetrieve-Python, aquascope) and the
        layout of an archived daily page (web.archive.org, 2024: the header
        is `D AVG F/R`, not the clients' `D_AVG_FR`). Trigger: the first
        deploy. From the fetcher's region, attach a DWS feed to a throwaway project and check it goes OK; if the
        page differs, the feed fails loudly (nothing is written) and
        `sources/dws.ts` plus its fixture change together. Codes that say
        the data is missing (151, 165, 170, 172, 246, 247, 255) become gaps;
        2026-10-26: the first live fetches (A2H012, a ten-year window) got
        DWS's ScriptServer error page twice. The feed now treats that page as
        the source unavailable (retried on the backoff, logged
        `unavailable` / `ScriptServer error page`) and asks for two years a
        request; the next live fetch says whether DWS was down or choked on
        the span;
        the rest are counted: agree with the hydrologist whether flagged flows
        (60 above rating, 150 extrapolated, 173 unreliable…) should be kept.
        Only H (river gauge) codes are accepted, sent as `SiteType=RIV`
        (#35). Also check a gauge that belongs to a dam: archived pages ask
        for some H stations (a dam's canals and downstream river gauge, e.g.
        those listed under a reservoir's HyDataSets page) with
        `SiteType=DC`; if RIV fails for one, derive DC from the catalogue
        rather than the code letter, which can't tell them apart.
  - [ ] **CHC blocked the fetcher (HTTP 403, 2026-10-25; #571, #604).** CHC's
        bot protection blocked the fetcher's addresses for reading about 3.6
        requests a second (6 files at a time, two Lambdas); the CHIRPS feeds
        were switched off, and #585 made a 403 pause the host and back the
        feed off. CHC replied 2026-10-27: their limits are per address (a
        block for hours above ~2 requests a second, 429 past 20
        connections), and they asked for one file at a time, about one
        request a second in total, and a contact in the user agent. Done
        (`fix/chc-polite-fetch`): the live client paces each host (one in
        flight, 1 s + 0–0.5 s between starts), `fetch-requests` is a FIFO
        queue with one message group per host (one fetch at a time across
        instances), every CHC read is one at a time, a fetch short of time
        answers the days it finished, and the user agent names
        `FEEDS_CONTACT` (Terraform `feeds_contact`, required on the
        fetcher). Left: the operator steps in [deployment.md § Re-enabling
        the CHIRPS feeds](./deployment.md#re-enabling-the-chirps-feeds-issue-604)
        (set `feeds_contact`, apply, release, switch the feeds on, watch the
        first day). Trigger: that release. Then tick this. (#605's ingest job reads
        the same `feeds_contact`, as `INGEST_CONTACT`.)
  - [ ] **Terms of use (operator decision, roadmap D7):** DWS's terms for
        automated retrieval, and CHIRPS-GEFS's licence (CHIRPS itself is
        public domain). Decide before a DWS or GEFS feed is used for a client.
  - [ ] **CHIRPS scale factor** (hydrologist, D7): a feed writes CHIRPS as
        published into `rain_chirps_mm`; the existing CHIRPS bias correction
        (Settings → Rain gaps) applies at run time, as for an uploaded series.
        **Provisional decision 2026-10-01 (to be confirmed by the client's
        hydrologist):** yes, CHIRPS needs one, and the run-time bias
        correction is it; no separate factor at ingest, so the stored feed
        stays as published ([calibration-research.md § Provisional decisions](./calibration-research.md#provisional-decisions-on-the-hydrologists-questions-2026-10-01)).
  - [x] Marking a fed series on the Data tab ("from CHIRPS feed", from
        `time_series.feed_id`): built, `SeriesMeta.feed` and the Data tab's
        *Written by the … feed* (#69). Merges are already audited
        (`series.merged`, `feeds/ingest.ts`).
  - [x] A debounced re-run after new data (WP-2.11, built).
  - [x] Emailing owners about a stale or failing feed: the `data_stale` and
        `feed_failing` alerts (WP-2.13), once the catchment switches them on.
  - [x] CHIRPS by bounding box (the roadmap's `{ bbox }`): `config.bbox`, the
        area-weighted mean of the 0.05° cells it overlaps, at most 100 cells in
        25 rows (issue #69; architecture.md § Data feeds).
  - [x] ~~**Request volume grows with feeds.** Each CHIRPS feed re-reads its
        last 50 days daily (~200 range requests).~~ **Only what can change
        is read (#69):** the ingest keeps a checked final marker
        (`last_meta.finalThrough`) and the next window starts after it; a
        `sat` fetch stops probing finals after the first batch without one,
        and doesn't re-read the preliminary days the series already holds
        (`heldThrough`; since 208 the CHIRPS cell cache's plan does this from
        the cache instead, issue #482). architecture.md § Data feeds, the window. On the
        fixtures a caught-up feed's daily fetch goes from 194 range requests
        to 3 (`sat`) and from 158 to 5 (`rnl`), and a backfill of final days
        moves on 120 days a window instead of 70.
  - [x] ~~**Ingest doesn't check a result's dates against the window asked
        for.**~~ **Fixed (#31, `029_feed_fetch`):** the `feed_fetch` job
        records its window on the feed before sending, and the ingest
        refuses an answer with a day outside it, and drops any answer but
        the newest fetch's (late or redelivered). A DWS backfill through an
        empty stretch now moves on too (#29, `last_meta.through`).
  - [x] ~~Related: "Run now" is deduped per feed but not rate-limited, and an
        hourly schedule re-reads CHIRPS (published daily) 24 times a day.~~
        **Done (#69, `111_feed_daily_only`):** every feed runs daily (the
        hourly schedule is gone for every source: none publishes more
        often), and "Run now" is a token bucket per feed, 6 presses that
        queue or pull a fetch, then one every 10 minutes (`429` with
        `Retry-After`).
  - [x] ~~A second project over the same CHIRPS cells downloads them
        again.~~ **Done (issue #482 part A, `208_chirps_cell_cache`):** the
        shared cell cache keeps each cell's days once, and a feed reads only
        the cells and days it lacks; a window the cache holds whole asks CHC
        for nothing, and the backfill's next window follows in 5 s
        (`CACHED_NEXT_SECONDS`) instead of a minute. architecture.md § Data
        feeds → The CHIRPS cell cache.
  - [x] **CHIRPS finals CHC rewrites in place aren't re-read** (issue #482's
        gotchas: the 2024 dailies were rewritten in 2025-12). **Done
        (210_chirps_final_recheck):** each final file's tag (ETag, else
        Last-Modified) is recorded per file in `chirps_file`; each CHIRPS
        fetch HEADs up to 40 cached finals not checked in 90 days and re-reads
        the cells of a file whose tag changed (`chirps_recheck_apply`, the
        one path that replaces a final, logged in `chirps_revision`), and every
        feed over a revised cell recomputes those days into its series with a
        History event. architecture.md § Data feeds → Re-checking finals,
        deployment.md § Data feeds (requests a month).

- **Run comparison** (the per-node daily series overlay is built, issue #8,
  [run-comparison.md](./run-comparison.md)):
  - copies that remember their source nodes (renamed farms in a copy don't
    match);
  - a value change is not isolated when the dates also changed;
  - default side A to the newest pinned run (roadmap WP-1.11): the pickers
    already mark pinned runs (015_run_pinned), but `compare/picker.ts`
    `defaultPair` still takes the previous run.
- **Export:**
  - ~~`.xlsx` output~~ **landed (WP-1.28, 2026-09-25)**: the run workbook,
    built in the browser from the bulk series route (api.md § Export). Left
    open:
    - [x] **Opened in Excel** (2026-09-25). Three synthetic workbooks from
      `buildWorkbook` (the unit test's input with the awkward names
      `=Upper farm`, `Summary`, and a long one with `[ ] : / * ?`; a 3-year,
      2-farm run; a 20-year, 8-farm run, 19 MB) were opened in Excel 16.113
      for Mac by the operator, who saw no repair prompt. The same files pass
      Python's `zipfile.testzip()` and open in openpyxl 3.1.5 with no
      warnings; every tab keeps its unit headers, real dates, full-precision
      values and `#,##0.00` display formats. Not scripted (macOS blocks the
      terminal from driving Excel), so a real client-size run and
      LibreOffice (not installed) are unchecked; worth one more look at the
      first client handover.
    - [x] **Smaller files** (2026-09-25): the workbook is zipped with the
      platform's `CompressionStream('deflate-raw')` (`zip.ts`) instead of
      SheetJS's fixed-Huffman deflate; a client-size run's file shrank to
      well under half, built in a few seconds. A unit test caps a synthetic 10-year run's
      size and reads every cell back.
    - No frozen header row or live formulas (SheetJS CE doesn't write panes;
      the formula audit workbook is the separate item in § Verification).
  - ~~a path for exports over 5 MB~~ **landed (WP-1.29a, issue #283,
    2026-09-30)**: the API's Function URL is in `RESPONSE_STREAM` mode and
    every CSV download streams, capped at 50 MB (a farm's daily CSV is
    ≈ 400 KB a year, so a century fits), the same code path on the local Node
    server ([deployment.md § Response streaming](./deployment.md#response-streaming),
    [api.md § Export](./api.md#export)). `export.json` and the bulk series
    pages keep the 5 MB JSON cap (an export must import back).
    - [ ] **Check it in production at the first backend deploy** (WP-1.29's
      acceptance criteria; the steps are in deployment.md § Response
      streaming): a farm daily CSV over 12 MB downloads through CloudFront,
      and sign-in and sign-out still work. AWS's response-streaming page says
      "Lambda function URLs do not support response streaming within a VPC
      environment", which reads as a client inside a VPC calling a URL (its
      example is a VPC client using `InvokeWithResponseStream`), not a
      VPC-attached function behind a public URL as here; only a real deploy
      settles it. If it fails, the durable fallback is WP-1.29 option (b),
      the CSV written to S3 and handed out as a signed URL (the reports'
      pattern), with the URL put back to `BUFFERED` and lambda.ts back to
      the buffered adapter together.
- **Accounts:**
  - Should sign-in require a verified email?
  - Should sign-up be invite-only, or email-first? Email-first closes the last
    account-squatting gap.
  - Is a 5-attempt, 1–15 min lockout acceptable, given anyone can lock another
    person's address that way?
- **Data ingestion:**
  - per-project API keys for logger feeds;
  - scheduled CHIRPS / DWS fetchers;
  - auto re-run after new data;
  - forecast days flagged (plan.md §1e).
- **Data quality:** gap filling.
- **WR2012 check (issue #4 phase 8, model.md §2.10c):**
  - [x] **A written explanation per run** (2026-09-24): migration 007
        adds `model_run.notes` (+ who/when stamp by trigger); the app may
        `UPDATE` only that column; `PATCH /projects/:id/runs/:runId`; the
        Run notes panel under WR2012, run comparison and the summary CSV
        carry it (data-model.md § Run notes).
  - [x] **Summary CSV export** carries the WR2012 block (reference, scaling,
        MAR ratios, monthly table, flag) and the run notes (2026-09-24).
  - [x] **SA-only help tag** (issue #76, 2026-09-27). `HelpEntry.countries`
        (ISO codes) landed; `wr90`, `quaternary`, `wr2012-check`,
        `wr2012-penalty`, `desktop-reserve-model` and `ga538` carry `ZA`, and
        the glossary shows "Applies in South Africa". Hiding them outside
        South Africa waits on country presets (international.md WP-I.4,
        which carries it).
- **Workbook import in the browser (WP-1.31).** Left open:
  - [x] **Peak memory on the largest workbooks** (2026-09-25).
        `readWorkbook` first unpacked only the parts it reads
        (`lib/spreadsheet/import/zip.ts`: the client workbook's peak memory
        clearly down and the read more than twice as fast), then stopped
        using SheetJS altogether:
        a streaming OOXML reader (`xml.ts` tokenizer, `workbookParts.ts`,
        `sheet.ts`, `sharedStrings.ts`) parses each part as it inflates and
        keeps each cell as typed-array slots, so the large [Flow data] XML
        is never held as a string or turned into an object per
        cell. Measured in
        Node (vitest fork, SheetJS on its browser code paths for the before;
        median of 3; the harness is a throwaway test that times
        `readWorkbook` + `extractProject` and reads `process.resourceUsage()`):
        on the client workbook peak RSS more than halved, most of what is
        left being the harness holding the file twice, so the read's own
        share fell by roughly an order of magnitude; `readWorkbook` about
        twice as fast. Synthetic fixture: peak
        129 → 114 MB (harness ~95 MB), read ~50 → ~25 ms. Parity: the
        fixture and local source-workbook tests give identical output, and a
        new cell-by-cell comparison with the SheetJS reader
        (`readerParity.test.ts`, and on the client workbooks in
        `sourceWorkbooks.test.ts`) finds no difference. The import worker
        101 → 25 KB gzip (the bundle guard's spreadsheet-worker ceiling
        107 → 95 KB, now the export worker's).
  - [x] **Strings SheetJS and openpyxl decode differently** (issue #22,
        2026-09-26). The reader kept SheetJS's string decoding, which differs
        from openpyxl, and so from the Python importer the port must match,
        in two cases: Excel's `_xHHHH_` escapes (SheetJS turned `_x000D_`
        into a carriage return, openpyxl leaves the text as written) and a
        formula's cached text (`t="str"`, which SheetJS entity-decoded twice:
        `a&amp;amp;b` read `a&b`, openpyxl `a&amp;b`). `sheet.ts` and
        `sharedStrings.ts` now decode cell text as openpyxl does
        (`xml.ts` `decodeXmlText`): one entity decode, no `_xHHHH_` handling,
        and, found while pinning it, the rest of what openpyxl does: a CR
        written as `&#13;` stays a CR (SheetJS turned CRLF into LF after
        decoding), a literal CR becomes LF, a reference beyond U+FFFF is one
        character (SheetJS truncated it), and a shared string drops every
        `x005F_` (openpyxl's `read_string_table`). Pinned by a hand-written
        fixture with openpyxl's output committed
        (`scripts/wbt-import/make_string_decoding_fixture.py`,
        `fixtures/string_decoding.*`, `test_string_decoding.py`,
        `stringDecoding.test.ts`); `readerParity.test.ts` still compares
        everything else with SheetJS cell for cell and lists exactly which
        fixture cells differ, and `sourceWorkbooks.test.ts` allows only
        differences `explainedByDecoding()` puts down to decoding. None of
        the workbooks seen so far changes (the parity tests stay green). Not
        changed: sheet names, defined names and number formats
        (`workbookParts.ts`) keep SheetJS's decoding, which differs from
        openpyxl only for a name containing a literal `_xHHHH_`; no b023
        workbook has one.
  - [x] **The notes and unmapped report are kept** (2026-09-25). The import
        dialog sends them beside the document (`importReport` on
        `POST /projects/import`, capped by zod) and they are stored in the
        import's transaction in their own append-only table, one row per
        import, rather than a `project` jsonb column (migration 017
        `project_import`; data-model.md § Import reports). Viewers read them
        through `GET /projects/:id/import-report` and on the Overview's
        Import record, both lists collapsed at first; not dismissible, since
        it is the audit trail. Not in `export.json` (api.md § Import report).
  - [x] **Measured in a real browser** (issue #23, 2026-09-26). The client
        workbook (a large `.xlsm`) imported through the real worker code in
        desktop Chrome 154, Safari 26.6, iOS Safari (iPhone 17e simulator,
        iOS 26.4) and Android Chrome 145 (Pixel 10 Pro emulator, 3 GB). A
        throwaway harness (not committed) timed `parse()` from File to result
        and sampled the tab's process memory (macOS RSS; Android RSS + swap,
        since the emulator swaps to zram) from just before the pick to the
        result; median of 3, growth over the tab's baseline, after against
        before:

        | Browser | Memory growth | Time |
        | --- | --- | --- |
        | Chrome (desktop) | about half | unchanged |
        | Safari (desktop) | under a quarter | about the same |
        | iOS Safari (simulator) | under a third | about the same |
        | Android Chrome (emulator) | under half | a little faster |

        Two causes, both fixed at the source in `zip.ts`. (1) WebKit's
        `DecompressionStream` inflates each input chunk into one output
        chunk, so the compressed [Flow data] handed over whole came out as a
        single very large chunk; compressed bytes now go in 64 KB slices,
        pulled on demand. (2) The worker loaded the whole File as an
        `ArrayBuffer` for the whole read; the zip reader now reads
        the File itself with `Blob.slice`: the end record and directory,
        then each needed entry 64 KB at a time. Safari's drop is larger than
        the buffers removed; why WebKit held the rest isn't pinned
        down (it also shrank with the big buffers gone). Guarded by
        `zip.test.ts` (a spy Blob: reading one part of a 3 MB archive reads
        < 100 KB of it, and the inflater never gets a slice over 64 KB).
        Pick to review screen in the real app (Playwright, disk-backed file,
        after) takes a few seconds at most in Chromium and WebKit. The result
        sent back to the page is well under a MB as JSON, so the copy between
        worker and page doesn't matter. **Not done: a real phone.** None was connected; simulators
        and emulators don't enforce a phone's per-tab memory limit. At the
        measured peak growth the import should fit comfortably, but the first
        client import from a phone, or any report of a failing import, is
        the trigger to confirm on a device (the harness notes in issue #23).

- **Publication** (roadmap WP-2.3 phase 1, 2026-09-25; [data-model.md §
  Publications](./data-model.md#publications-022_publicationsql),
  [api.md § Publication](./api.md#publication)). Built: `022_publication`,
  `farmProjection` / `catchmentView` in the engine, the publication routes,
  the farm-view API routes of WP-2.6 (index, view, CSV), publishing from the
  Runs tab, the seeded publications. Left open:
  - [x] **Share links** (WP-2.3 phase 2, 2026-09-25): `025_share_links`
        (`share_link`, `app_share_view`, `app_share_series`), the owner
        routes and the public `POST /share/view` / `/share/series`, the
        `/share` page and the Overview's Share links panel
        ([api.md § Share](./api.md#share),
        [security.md § Share links](./security.md#share-links)). The flow
        series answer only at `FARMER_K` farm holders (design §10.3), which
        is stricter than the roadmap's D2 note "always show outflow".
  - [x] **Audit events for share links** (done: `share/routes.ts` records both) (`share_link.created` /
        `share_link.revoked`): today the row records `created_by` /
        `created_at` and `revoked_by` / `revoked_at`, and a link is never
        deleted so that record stays. Needs WP-2.4's `audit_event` (issue
        #28); add the two writes to `backend/src/share/routes.ts` in the
        same change, and then decide whether revoked links may be purged.
  - [x] **Audit events** for publishing and for notice changes (done:
        `publication.published` and `publication.notice_changed`, `publish/routes.ts`): today only
        `published_by` and `updated_at` / `updated_by` record them. Needs
        WP-2.4's `audit_event`; add the writes in the same change.
  - [x] **Roadmap UI around it** (2026-09-25): the Overview's "Published
        baseline" card (read-only; editors link to the Runs tab's notice
        editor), viewers opening the Runs tab on the published run, "compare
        with published" (the compare page's default and offer, and the Runs
        header link), and `publishedAt` on `GET /projects` for every member
        ([ui.md § Summary](./ui.md#summary), [run-comparison.md](./run-comparison.md)).
  - [x] **The binding EWR site is stored** (engine 1.5.0, issue #64). A
        run stores `ewr_binding_site` per farm upstream of two or more EWR
        sites (the site's index, blank on a day without a charge; any other
        farm's follows from its charge), and the projection and the Runs
        tab's window picker read it, so the binding site is exact on a
        transfer loop too; a run from before 1.5.0 falls back to the
        recompute ([model.md §2.7b](./model.md)). About 195 kB before
        compression (1.6 % of the run's series) on Sandspruit, nothing on
        the single-site examples.
  - [x] **The chart series and per-farm history routes** of WP-2.6
        (issue #74): `GET …/farm/:nodeId/series?key=&from=&to=` (one farm
        allowlist series from the published run, the year to `dataUntil` by
        default, sliced in SQL) and `GET …/farm/:nodeId/history` (the farm's
        own figures in the last 12 publications), `farms/view.ts`,
        [api.md § Farm](./api.md#farm). The farm page keeps rendering from
        the projection (design §12: "compared with last season" from
        `lastSeason`, not `/history`); nothing on it calls them yet.

## Tooling round 4 (2026-10-03)

- [x] **Worktree databases collided.** `water_test_w<n>`, `water_w<n>` and
      `water_e2e_<n>` hashed each worktree's path into 98 slots, and three
      worktrees (`wm-r2-delineate-job`, `wm-r2-followups2`,
      `wm-r3-licensing-authority`) all got `water_test_w3`: run at once, each
      dropped the others' schema (missing tables, 500s on sign-up). **Done:**
      a worktree's databases are named by 16 hex digits of a SHA-256 of its
      real path (`water_test_w<tag>`, `water_w<tag>`,
      `water_e2e_w<tag>_<slot>`; `backend/src/config/checkout.ts`), and its e2e
      ports by a slot from a registry in the shared `.git`
      (`e2e/support/slots.ts`, taken under a lock, a removed worktree's slot
      taken back), so no two live worktrees share either. The main checkout
      and CI keep `water`, `water_test`, `water_e2e`, :3101 and :7801. The old
      databases are simply no longer used; testing.md § Several checkouts at
      once has the command that drops them. This supersedes the 2026-09-25
      e2e slot entry above (§ e2e runs from parallel worktrees).
- [x] **CI's Postgres service image floated.** `ci.yml`'s two `services:
      postgres` (db-test, e2e) ran `postgres:17-alpine` by tag, and
      Dependabot updates neither a workflow's service images nor (on its own)
      a digest it can't see. **Done:** both are pinned to the digest
      docker-compose.yml gives the same image
      (`postgres:17-alpine@sha256:b0f9560a…`, the tag's multi-arch index from
      `docker buildx imagetools inspect`), and `pnpm check:pins`
      (`serviceImageProblems` in `scripts/guards/check_playwright_pins.mjs`,
      tests in `check_service_image_pins.test.mjs`) refuses a workflow
      service image without a digest, one docker-compose.yml doesn't run, or
      one whose digest differs from compose's, so a Dependabot compose bump
      fails until ci.yml's services move with it. **Superseded (2026-10-23,
      #570):** ci.yml had already moved off `services:` (issue #521), but
      coverage.yml's DB job still pulled Postgres through one and ECR Public
      refused it on #545. It now starts compose's services through
      `scripts/ci/service-image.sh` like ci.yml, and `serviceImageProblems`
      refuses any `services:` image at all.

## Pipelines

- Releases are `web@X.Y.Z` / `backend@X.Y.Z` GitHub releases, run through a
  preflight → build → `production` approval → deploy pipeline
  ([deployment.md §4](./deployment.md)).
- [x] Dependabot's `pip` entry watched the repo root, which has no Python
      manifest; since 2026-09-25 it watches `brand/` and `scripts/wbt-import/`
      (the openpyxl pin the importer CI job installs).
- [x] **`help.spec.ts:289` flake under heavy load** (fixed 2026-09-26): "an
      old /help#term link goes on to the glossary entry" once found the
      article scrolled out of view at 10 workers. The glossary scrolled to
      the entry once, after the first render; the heading font
      (`font-display: swap`) landing later re-flowed everything above it.
      Now `lib/help/anchor.ts` (`holdAnchor`) holds the entry at the top:
      it scrolls again when `document.fonts.ready` resolves and whenever
      the page's height changes (a ResizeObserver on the body), until the
      reader scrolls, taps or presses a key themselves, or the hash changes.
      /farm/words had the same one-shot scroll and uses it too. Tests:
      `anchor.test.ts`; help.spec.ts's hash tests passed 45/45 at
      `--repeat-each=15 --workers=8`. A traced repro (help.spec.ts at
      `--repeat-each=40..50`, 12 workers: 2–6 failures a run before) showed
      the re-flow was the glossary's own stylesheet, not the font (only `h1`
      uses Outfit): the scroll ran with the entry's `scroll-margin-top` at
      `0px` and the unstyled entries ~3,000 px taller, landing at the page
      end; the body's resize when the CSS lands is what `holdAnchor` catches.
      Why the page renders before its CSS: the next entry.
- [x] **A client navigation could render its page before the page's CSS
      had loaded** (found tracing the entry above; fixed 2026-09-26).
      SvelteKit calls each route node's loader twice per navigation (a
      warm-up in `load_route`, then the real call in `load_node`), and Vite's
      preload helper awaits a chunk's CSS only on the first call (the second
      finds it in its `seen` map and returns at once; unchanged on Vite
      main). So when a page's stylesheet was slower than its JavaScript, the
      page painted unstyled for a moment and anything measured then was
      wrong. The root layout now has `onNavigate(() => stylesheetsReady())`
      (`lib/nav/stylesheets.ts`): SvelteKit awaits it before the DOM update,
      and it resolves once every `<link rel="stylesheet">` without a
      `.sheet` has fired `load` or `error`. A link that fires neither within
      10 s is logged (`console.error`, with its address) and the page renders
      without it, so a broken stylesheet can't hang navigation. A first load
      has no `onNavigate`; the glossary's `holdAnchor` still covers that
      case. Evidence (loaded batch, help + portfolio at `--repeat-each=40`,
      12 workers): the glossary's first render had its CSS 39/40 times
      before the fix and 40/40 after; waits under load were a few ms, and
      none reached 1 s in 1,840 tests. Unloaded click → glossary on screen:
      median 59.5 ms before, 58.9 ms after (25 runs each). Tests:
      `stylesheets.test.ts`. **Workaround removed 2026-10-30:** Vite 8.3.4
      fixed the cause, so `stylesheets.ts` and its test went; help.spec.ts's
      slowed-stylesheet test guards it now (see "Update Vite to 8.3.4").
- [x] **Report the CSS-before-render race upstream.** A ready-to-file
      report (versions, cause with code references, failing trace, a fix
      for each project, our workaround) is in
      [upstream/sveltekit-css-before-render.md](./upstream/sveltekit-css-before-render.md):
      file it on `sveltejs/kit` with a cross-reference on `vitejs/vite`.
      Filing publishes to an outside project, so it's the operator's call.
      Trigger: anyone with a GitHub account and ten minutes; once fixed
      upstream, `stylesheetsReady` can go after a version bump.
      **Not needed (2026-10-30):** Vite fixed the cause on its own in 8.3.4
      (vitejs/vite#23662, issue #23652), so nothing was filed; the doc stays
      as the record, and `stylesheetsReady` is gone (next entry under
      Housekeeping, "Update Vite to 8.3.4").
- [x] **`POST /projects/:id/runs` holds a DB connection for the whole engine
      run** (found by #41): the engine ran inside the request's
      transaction, so a long run pinned a pooled connection. Fixed: the
      inputs are read in a READ ONLY REPEATABLE READ transaction, the engine
      runs with none open, and the run is stored in a second transaction that
      checks the caller's role again (`runOutsideTransaction`,
      `runs/execute.ts`). The run stores the inputs it was computed from, so
      it always reproduces; a scenario run refuses (`409`) if the scenario's
      ops or base changed meanwhile. The same split covers scenario runs, an
      import's run, "Check reproduction" and storing an uncertainty ensemble.
      Jobs (`rerun`, `yield`) keep the engine in their transaction on purpose
      (their writes commit with `done`; the worker serves no request).
      The engine still occupies the Node thread while it runs; moving it to a
      worker thread is a separate change, only worth it if the API serves
      concurrent requests per process (it doesn't on Lambda).
      [architecture.md § A model run](./architecture.md#a-model-run),
      `runs/connection.db.test.ts`.
- [x] **Four e2e failures in a full local run on cb652174** (#41's class,
      2026-09-26):
      - `examples.spec.ts:70` ("Farmers (3)") was shared state, not load:
        `language.spec.ts` linked a new farmer to the seeded Sandspruit, so
        when it ran first the list read "Farmers (4)" (fails every time
        with one worker and that file order). It now uses a catchment of
        its own. #41's Members-table cases are a different thing: that
        table already waits on its loaded rows.
      - `published-baseline.spec.ts` ran twelve page loads in one 30 s
        budget; no step waited over 3 s, the budget ran out wherever it
        was. Split into three tests (24/24 at 16 workers, where the single
        test failed 4–6 of 8).
      - `runs.spec.ts:110`, `:169` (the hydrograph and EWR canvases): no
        race, the canvas appears once the flows load. But the flows were
        requested only when the charts mounted, after the browser had
        rendered the whole results page (0.4–1.1 s under load), and after
        the Runoff panel's stores and the notes count further down, so on
        HTTP/1.1 (6 connections a host) the EWR series could queue. The
        Runs tab now requests them as the run's detail arrives
        (`prefetchSeries`, `runs/cache.ts`). Chart failures at 16 workers
        went from 11 to 2 in 176 tests, at the same load.
      - Every authenticated request read the session watermark in its own
        transaction (3 round trips); now one statement
        (`queryWithoutUser`, `auth/session.db.test.ts`).
- [x] **The Runs tab's first chart still missed a 5 s wait on an
      oversubscribed machine** (2 of 96 `runs.spec.ts` tests at 16 workers,
      load average ~37 on 16 cores; none at the configured 6 workers,
      120/120 in a 10× repeat): `/auth/me` gated the page's own requests (one
      hop on every page load), and the browser spent about a second
      rendering the whole results page before any chart drew. Fixed
      2026-09-27 (#17): the root layout starts the catchment page's requests
      beside `/auth/me` (`lib/workspace/firstLoad.ts`; the page still mounts
      only once auth answers, and a failed `/auth/me` drops them), and Runs &
      results renders the groups below the flow charts only after the
      hydrograph is painted (`runs/RunCharts.svelte`; a `#res-…` link to one
      of them renders them at once). Time to the hydrograph's first paint,
      production build, median of 9 loads of an 8-year run, A/B on the same
      loaded laptop: 323 → 268 ms, and 997–1167 → 643–755 ms at 4× CPU
      throttling ([architecture.md § First load](./architecture.md#first-load-frontend)).
      Pinned by `auth.spec.ts` (request order) and `runs-page.spec.ts` (paint
      order). What is left in the chain is the Runs tab's own: its chunk, then
      the run's details, then its flows, each after the last; a chart wait
      failing at 6 workers again is the trigger to start the shown run's
      details beside the page's requests too.
- [x] Optional:
      - ~~a read-only Terraform plan role, for a real `terraform plan` in CI~~
        **Won't do (2026-11-01):** `.github/workflows/terraform.yml`'s header
        says there is deliberately no credentialed plan. The only role CI can
        assume is the production-gated deploy role, so a plan would need a
        reviewer approval on every infra push, the sops key and the private
        infra-secrets checkout, and would still lack read permissions; a
        second role trusted for pull requests would widen the OIDC trust for
        little gain over the mocked-provider `terraform test` plans. The
        real plan stays an operator step (infra/README.md § Operator steps,
        step 8).
      - ~~a CodeQL Python leg for `scripts/wbt-import`~~ **Done (2026-09-28,
        issue #75):** `security.yml` analyses `python` too (the importer and
        the smaller Python tools), on Python 3.14.
- [ ] **Ingest: what the gate on boto3's calls and the body deadline leave**
      (found 2026-12-25 as "outside the time bound"; the client factory
      followed on 2026-12-26, then the gate and the body deadline the same
      day; this entry was "boto3's calls are bounded one at a time, not
      gated on the time left"). Every HTTP request the ingest Lambda makes
      through `ingest/polite.py` (and the CDS and Earthdata Login calls)
      starts only with its timeout plus `finish_s` left (below) and has a
      whole-attempt deadline over its status line, headers and body. boto3's
      clients (`zarrstore.py` and `lease.py` for S3, `cdsjob.py` and
      `imerg.py` for Secrets Manager, `cloudwatch.py`) are all built by
      `ingest/awsclient.py` with `connect_timeout` 2 s, `read_timeout` 6 s
      and two attempts, so one call ends within 28 s (`WORST_CALL_S`),
      inside `polite.MIN_FINISH_S` (30 s). *Done 2026-12-26:* each call is
      refused (`awsclient.NotCalled`, a `polite.RetryLater`) once under
      `awsclient.GATE_S` (28 s) of the invocation is left, and an S3 body is
      read against a deadline (`awsclient.BoundedBody`). What is left:
      - *The gate is sized for one address timing out.* `GATE_S` is one
        call's worst case with ONE address timing out. With every address of
        a service black-holed the last gated call can outlast the Lambda by
        `awsclient.overrun_s`: 4 s (S3, 2 addresses), 8 s (CloudWatch, 3),
        20 s (Secrets Manager, 6); botocore 1.44.23 / urllib3 2.8.0 offer no
        total over the address walk (`util/connection.py:60-81`,
        `httpsession.py:319`, `:478`). **Durable fix:** gate at the
        per-service sum; the floor under every request follows `GATE_S` by
        itself, and `test_fetch_floor.py` and `test_time_bounds.py` say which
        reserves must move. **Trigger:** a mirror-ingest timeout in a region
        whose endpoints don't answer.
      - *Done 2026-12-26: the floor under every request is derived.* A
        healthy ending that started from `MIN_FINISH_S` (30 s) had 2 s of S3
        calls before the gate refused the next. `polite.finish_s(calls)` is
        now calls × `awsclient.GATE_S` + 2 s, with each job's
        `CALLS_AFTER_REQUEST` (CHIRPS, IMERG Late and Final and NASA POWER 1,
        ECMWF 3, the CDS jobs 2), and `MIN_FINISH_S` is `finish_s(1)`. Moved
        with it: `ecmwf_forecast.STEP_RESERVE_S` 240 → 326 s and
        `cdsjob.SUBMIT_FLOOR_S` 98 → 128 s.
      - *`power_et0` has the least time per S3 call after its last response.*
        30 new days are 874 calls one after another in the fixtures run,
        against `AFTER_DOWNLOAD_S` 60 s: 0.07 s a call. A run that finishes
        its requests near its reserve and meets slower calls ends as
        `NotCalled`; the days written stay, the rest are fetched again next
        run. Only a first run or a long gap writes that many. **Durable
        fix:** stage all the days once and upload the chunks in one pass, or
        in parallel. **Trigger:** a `NotCalled` from `power_et0`, or a
        measurement of the Lambda's own call times.
      - *Time after the last download is measured on a laptop only*
        (`ingest/README.md`, the time bound); no reserve was changed on it.
        **Durable fix:** log the seconds and the calls between the last
        download and the end in the Lambda's `mirror_ingest` line, then set
        `AFTER_DOWNLOAD_S` from production. **Trigger:** the next change to a
        reserve.
      - *A flush or a marker the gate refuses replaces the refusal it
        followed.* `imerg_final`'s flush in `finally`, and the marker writes
        in `cdsjob.run`, `c3s_seasonal.run`, `imerg.ask` and
        `nasapower.run_recent`, raise `NotCalled` over the `StopRun`, so the
        run leaves as `RetryLater`. The marker always has time to start at
        the floor, so this needs a call that outlasts its bound. **Durable
        fix:** log and keep the `StopRun`, as `ecmwf_forecast.run` does.
        **Trigger:** the next change to one of them.
      - *The other products' lag and answer are not best effort under the
        gate.* Only `lambda_handler`'s CHIRPS path (`_publish_lag`,
        `_result`) and `CloudWatchSink` skip with a warning. The endings in
        `imerg.py`, `imerg_final.py`, `ecmwf_forecast.py`, `era5land.py`,
        `agera5.py`, `nasapower.py` and `c3s_seasonal.py` read the manifest
        for the lag through the gated mirror, so with under 28 s left a run
        whose work is saved ends as `RetryLater` (clean and resumable, but
        it pages). Those endings were not read line by line. **Durable
        fix:** one shared `publish_lag(mirror, product, metrics, today)`
        that all handlers call, with the skip, and a test per product on a
        fake clock.
      - *Done 2026-12-26: every response body has a deadline.* A
        `get_object` body is cut at `BODY_S` by shutting its socket down,
        tested over real TLS too. A body botocore reads inside the call (a
        listing page, a secret, a write's or a metric's answer, an error
        document) is cut the same way at `WORST_CALL_S` from the call's start
        (`awsclient._Sender`, on botocore's documented `before-send` event),
        so it adds nothing to the gate's 28 s.
      - *Still not cut: trickled status lines and headers, and a request body
        the peer takes in dribbles.* Each socket read has the 6 s read
        timeout to itself and each send the 2 s connect timeout; both happen
        inside urllib3's `urlopen`, before there is a response to reach the
        socket through. **Durable fix:** a connection class with the call's
        deadline (what `polite.py`'s `_BoundedHTTPSConnection` does), which
        would also bound the walk over addresses. botocore 1.44.23 has no
        public option for its connection classes, so it means a transport of
        our own returned from the `before-send` handler `_Sender` already
        registers, or an upstream option. **Trigger:** a mirror-ingest
        timeout whose log ends inside an S3, CloudWatch or Secrets Manager
        call.
      - *A lease release that fails with a botocore error still masks the
        block's own error.* `lease.py` leaves the lease to expire, with a
        warning, when the release is refused (`NotCalled`) or its answer is
        cut (`BodyTooSlow`; done 2026-12-26). A transport or service error
        from the release's own get or delete still replaces the error the
        block ended with, and turns a run whose work is saved into a failure.
        **Durable fix:** decide the same for those errors. **Trigger:** the
        next change to `lease.py`.
      - *[deployment.md](./deployment.md) gives the ECMWF job's old hours.*
        Its "What a run does" says every 20 minutes from 10:00 to 13:40 UTC;
        `infra/ecmwf.tf` schedules 14:10 to 17:50, as the alarm note further
        down the same section says. That note's advice on when to apply
        ("after 13:40", "before 10:00") reads from the old window too.
      - *Fewer attempts than before for the S3 writes.* botocore's default
        was three attempts; the factory gives two so the worst case fits 30
        s. A month's write is up to 868 `put_object` calls, and a call that
        fails both attempts fails the invocation (the next run redoes the
        month). If mirror-ingest errors start naming S3 500s or `SlowDown`,
        raise `TOTAL_ATTEMPTS` together with a shorter `READ_TIMEOUT_S` (3 ×
        (2 + 5) + 2 × 6 = 33 s does not fit; 3 × (2 + 4) + 2 × 6 = 30 s
        does) and let `test_awsclient.py` hold the sum.
      - *The real-socket test still runs on the real clock*
        (`test_polite.py` `test_a_real_socket_is_cut_at_the_deadline`): it
        no longer asserts a duration, but a stall of about two seconds in
        the middle of its three (no byte reaching the client between 1 s and
        3 s) would leave no cut timeout to observe and fail it. Before, a 1
        s stall anywhere failed it.
      **Also outside, smaller:** the name lookup (the resolver's timeout),
      connecting (the request timeout for each address the name has) and the
      TLS handshake (per socket operation). **Trigger:** a mirror-ingest
      timeout whose log ends inside an S3, CloudWatch or Secrets Manager
      call, the next change to the reserves, or the next work on ingest
      reliability.
- [ ] **Renderer tracking issues: confirm on real runs (2026-12-26).**
      `renderer-apt-snapshot.yml` now writes its issue through
      `scripts/ci/renderer_apt_snapshot_issue.mjs` and the shared
      `scripts/ci/tracking_issue.mjs` (`keep`, `settle`), and
      `renderer-deps.yml`'s publish job writes its run summary after reading
      the pushed image back without a login
      (`renderer_deps_pin_issue.mjs summary`; the pin command only when that
      read worked, the rule `pinCommand` gives the issue too). Both are
      covered by `node:test` against a fake `gh` and `docker`; neither
      workflow can run locally. Owed, on the first runs after merge:
      - the next Monday run of `Renderer apt snapshot age` (or a manual run)
        is green with the snapshot fresh and opens no issue;
      - the next `Renderer deps image` run on `main` while the package is
        still private: red, its summary carries the visibility step and no
        `renderer_deps_image.mjs pin` line, and the `renderer-deps-pin`
        issue is rewritten, not duplicated;
      - the run after the owner makes the package public: green, the summary
        and the issue carry the same command.
- [ ] **Read CI's first `runner-report:` line and write it into
      docs/testing.md § Memory.** The step **Runner cores and memory**
      (`scripts/ci/runner_report.mjs`; jobs `test`, `test-west`, `db-test`,
      `e2e`, `verify`) was added without a CI run to read, so the doc still
      rests on GitHub's table (4 cores, 16 GB) and says "to be read from the
      first run". After the first run on the PR or main:
      `gh run view <run> --log | grep runner-report:`, then replace that
      paragraph with the run id, date, `cores`, `mem_total_mib` and
      `vitest_worker_cap`, and say so if any job differs from the others or
      from 4 cores and 3 workers. The weekly Coverage workflow's `unit` job
      (`.github/workflows/coverage.yml`) runs the same configs and does not
      print the line yet: add the same one-line step there when that file is
      next touched.
- [x] **`check_node_floor`'s matrix lookup is by key name, file-wide**
      (2026-12-26). A `node-version: ${{ matrix.node }}` made every `node:`
      mapping key in that workflow a Node version to check, not only the one
      under `strategy.matrix`. *Done later the same day:* the guard reads
      each workflow with its own small YAML reader (`parseYaml`, now in
      `scripts/guards/yaml_subset.mjs`; the scripts stay
      dependency-free) and resolves `${{ matrix.<axis> }}` in the
      `strategy.matrix` of the job that uses it. This entry had said the old
      lookup "fails closed: an unrelated `node:` key would be flagged, never
      passed". That was wrong in one case: it also passed a job that read
      `matrix.node` with no such axis of its own whenever another job in the
      file had one (seen with the old guard on a two-job file: no problem
      reported).
- [x] **A matrix leg with no Node version at all is not flagged**
      (2026-12-26, `scripts/guards/check_node_floor.mjs`). When an axis
      exists but an `include:` entry adds a leg without it, `node-version`
      is empty on that leg and `actions/setup-node` leaves the runner's own
      Node on PATH. The guard checks the values an axis has, not that every
      leg has one; the only hold on such a leg is the running-Node check,
      and only in jobs that run the guards. No workflow has a Node matrix
      today. **Durable fix** if one is added: expand the matrix's legs (axes
      × include) and fail a leg whose axis is missing. *Done later the same
      day:* the guard expands the legs (`matrixLegs`), requires every leg to
      have the axis a `node-version` reads, and fails an
      `actions/setup-node` step that gives no version at all. What that
      leaves is the next three entries.
- [x] **`check_node_floor`: `${{ matrix.Node }}` against an axis `node`**
      (2026-12-26). GitHub reads the name whatever its case; the guard failed
      the use as "gives it no value". *Done later the same day:* names in the
      use, the axes and the `include` / `exclude` entries match whatever
      their case. A matrix that a `node-version` reads fails when two of its
      names differ only in case, or when it writes `Include` or `EXCLUDE`,
      which GitHub's docs don't cover.
- [x] **`check_node_floor`: matrix values are compared as text**
      (2026-12-26). `1` and `1.0`, or `true` and `True`, were two values.
      *Done later the same day:* plain scalars are typed as YAML 1.2 core
      does before comparing (`sameValue`). GitHub's docs don't say how
      `include` / `exclude` values are compared, so a pair that is equal by
      its `==` but not as typed values (1 and '1', linux and Linux, 0 and
      null) fails as undecided when a match turns on it.
- [ ] **`check_node_floor` reads workflows only** (2026-12-26). A composite
      action under `.github/actions/` that runs `actions/setup-node` is not
      read (there is none today), and the "setup-node with no version" check
      matches `actions/setup-node@…` by name, so a fork or a wrapper action
      is not seen. **Trigger:** the first composite action or setup-node
      fork in the repo.
- [ ] **The import walk's code reader decides regex-or-division by the
      character before the `/`** (2026-12-26, `codeOf` in
      `backend/src/config/nodeVersion.test.ts`). After `)`, `]` or `}` a `/`
      is read as division, so a regular expression literal that starts a
      statement after a block, or follows `if (x)`, would be read as code.
      It reads all 1,879 backend and engine sources today without losing its
      place, and a misread normally ends in "does not close", which fails
      the test, but that is not guaranteed. **Durable fix:** TypeScript's
      own scanner (`ts.preProcessFile`), which is exact; the backend's
      `typescript` 7.0.2 ships no JS parser API (only
      `typescript/unstable/*` over the native binary), so this waits for a
      stable API or a parser the tests already depend on.
- [x] **`parseYaml` is private to the Node floor guard** (2026-12-26).
      *Done later the same day:* it is `scripts/guards/yaml_subset.mjs`, with
      its own tests. `check_workflows.mjs` and `check_playwright_pins.mjs`
      still read workflows by line patterns; they can import it when one
      needs job- or step-scoped reading.

## Server-side reports (WP-2.15 Phase B, issue #26)

- [x] **`http-cache-semantics` 4.2.0 in the renderer image (GHSA-ch52-4w7c-c8xp, 2026-10-03).**
      Fixed 2026-10-04: 4.3.0 shipped with the fix, and
      `backend/renderer-deps/package-lock.json` now resolves it (through
      `aws-lambda-ric` → `node-gyp` → `make-fetch-happen`, build-time only).
      The `osv-scanner.toml` entry is gone.
- [x] **A burst of renders outlived its render tokens on the renderer's
      queue** (round 4 review). The worker issued each 5-minute token just
      before sending, and the renderer runs 2 at a time, so a burst (many
      Monday 07:00 schedules) left requests waiting past their token's life;
      the renderer answered them "expired, retry" and the worker's 3 requests
      could all be spent that way. Done: render slots (`353_render_slot`,
      `reports/renderSlots.ts`): never more requests in flight than
      `RENDER_CONCURRENCY` (Terraform's `local.renderer_concurrency`, also the
      trigger's `maximum_concurrency`); the token is issued only on send; the
      rest wait in the job table, in order, their attempts given back; a slot
      frees on the answer to the request in flight (its echoed `requestId`, a
      digest of its token; a stale or redelivered answer frees nothing, one
      without an id only an unnamed slot), a failed send, or 10 minutes, and
      each free makes the next waiter due at once and wakes the worker. A
      re-asked report waiting for a slot moves `sent_at` to each ask. An expired,
      never-rendered answer (an SQS redelivery) asks again uncounted, up to 5
      times. Reports, packs and applicants' copies alike; a report's answer
      window counts from its send (`report.sent_at`). Tests:
      `reports/renderSlots.db.test.ts`, the handler unit tests,
      `lambda-worker.test.ts`.
- [ ] **A release no longer needs snapshot.ubuntu.com once the deps image
      is pinned (issue #987, 2026-12-25).** Built: the Dockerfile's
      `deps-export` stage, `.github/workflows/renderer-deps.yml` (publishes
      it to GHCR from `main`), the pin `backend/renderer-deps/image.json`
      and `scripts/guards/renderer_deps_image.mjs`, which every build asks
      (`check:pins` and the workflow guard's `packages` rule hold them;
      deployment.md § Reports, the prebuilt deps image). The pin is unset,
      so builds still run the deps stage. A stale or unset pin now opens
      one `renderer-deps-pin` issue with the digest and the pin command
      (the workflow's `pin-issue` job,
      `scripts/ci/renderer_deps_pin_issue.mjs`; closed by the run that
      finds the pin matching), so the second PR no longer depends on
      someone reading a build warning. That job has not run on GitHub yet:
      its first run is the one below, and what to check there is whether
      the publish job's `digest` output reaches it when the job's last
      step fails, and that `docker buildx imagetools inspect --format
      '{{.Manifest.Digest}}'` prints the digest the pin command wants.
      **Left, in order** (the issue carries these as its three steps): the
      workflow's first run on `main`; the owner makes the GHCR package
      public; a PR runs `renderer_deps_image.mjs pin <digest>`, whose
      `renderer-image` job is the first build on the published image (that
      a `--build-context` named like a stage replaces it, so the stage never
      runs, was checked on a toy Dockerfile with buildx 0.39; the real
      image has not been built that way yet). Tick this when that PR is
      green.
- [ ] **The renderer image has never run on Lambda.** CI and
      the gates cover the render path with the local Chromium (the worker's
      inline renderer, MinIO, Mailpit, e2e) and the renderer Lambda's
      message handling with stubs. **Built and emulated (2026-09-28, issue
      #75):** `pnpm check:renderer-image` (CI job `renderer-image` on every
      PR, and `deploy-backend.yml` before it ships the image) packages the
      Lambdas, builds `backend/renderer.Dockerfile` and runs
      `infra/scripts/smoke-renderer-image.sh`: as a uid with no passwd entry
      on a read-only filesystem, Chromium prints a PDF with the Lambda launch
      flags, the handler answers an unparseable record under the Lambda
      runtime interface emulator (pinned v1.37 by SHA-256), and the init
      check refuses a missing `REPORTS_BUCKET`. Its first run found a real
      bug: `aws-lambda-ric` 4 refuses to start without `LAMBDA_TASK_ROOT`,
      which AWS's own base images set and this image didn't, so every render
      would have failed at init; the image now sets it. Still open: a full
      render through the handler needs the deployed site, bucket and queues
      (the production check refuses local URLs), so after the first deploy
      render one report in production and check its alarms (#92; tracked in #108).
- [x] **The DB test files ran in parallel**, although
      `backend/vitest.workspace.ts` sets `fileParallelism: false` for the
      `db` project and several tests say "a tick here sees only this file's
      jobs": Vitest 2 ignores that option inside a workspace project
      (checked 2026-09-25 with two sleeping test files). One file's tick then
      claimed another's jobs, and with the report tests' queued renders in
      the mix the job and feed tests failed intermittently. Fixed at the
      root on main (b92608e): the `db` project pins one fork
      (`poolOptions.forks.singleFork`), which does serialise the files. The
      report branch's duplicate `--no-file-parallelism` flag was dropped at
      merge. Making every tick-based test hermetic would let the files run in
      parallel again.
- [x] **MinIO's upstream image is gone** (the `minio/minio` Docker Hub
      repository answers "pull access denied"; MinIO stopped publishing
      community images in 2025). docker-compose pins the community fork's
      build (`pgsty/minio:RELEASE.2026-08-04T00-00-00Z`, github.com/pgsty/minio,
      ~800k pulls). Re-check it on each bump; the alternative is any other
      S3-compatible local server, since the app only uses the S3 API.
      **Re-checked 2026-09-28 (issue #75):** that build is still the fork's
      newest (releases every one to two months since April, ~910k pulls).
      The bumps now come to the re-check on their own: Dependabot's
      `docker-compose` entry (`.github/dependabot.yml`) proposes each new
      tag (the entry's comment says what to re-check), and CI's DB and e2e jobs
      start MinIO from the bumped tag, so a fork that stops working fails
      that PR.
- [x] **The printed network schematic is unreadable past ~10 units
      (2026-09-27).** The report prints `NetworkSchematic` scaled to the A4
      width (`svg.schematic { max-width: 100% }`), and the tree lays every
      unit that drains into one node side by side: a 30-unit catchment
      becomes a 4,500 px strip printed at ~15 %, its names about 1.5 pt
      (the on-screen report scrolls it inside its box, so only paper and the
      server PDF suffer). The Inputs table still lists every node, so
      nothing is lost, but the picture is useless. Durable fix: a print
      layout for the schematic that wraps a wide row of siblings onto
      several rows (or lays out to the A4 box, as `fill` does for the
      Network's map) with a readable floor for the labels, and an e2e case
      printing a 30-unit report that checks the label size in the PDF
      (`pdftotext -bbox`). Trigger: before a client prints a report of a
      real catchment (which can have many units), with the next change to
      `NetworkSchematic` or the report's print CSS. **Done (2026-09-27):**
      the report prints a second copy drawn with `paper`
      (`wrappedSchematicLayout`, at most five columns, a wide row of
      branches wrapped onto more rows with a gutter for their rivers; the
      screen copy is unchanged and hidden in print). A 30-unit catchment
      prints on one page with its names at ~7.6 pt of type;
      `report-schematic-print.spec.ts` prints one and checks every name's
      box in `pdftotext -bbox` (CI installs poppler-utils). Still open: the
      drawing isn't split at a page break on purpose, so a network more than
      ~12 rows deep (a long main stem wraps down, not across) runs over the
      A4 height as one picture; see the entry below.
- [x] **A printed schematic taller than a page (2026-09-27).** The paper
      layout bounds the width, not the height: a main stem of 12+ gauges
      in a chain, or many wrapped rows, is taller than A4's ~1,000 px and
      Chromium carries the one SVG over the page break wherever it falls,
      possibly through a row of names. Durable fix: split the paper drawing
      into page-high bands at a row boundary (draw each band as its own SVG
      with the rivers continuing off its edge). Trigger: a real catchment
      deeper than ~12 rows, or a client report with a cut name. **Done
      (2026-09-27):** `paperBands` cuts a paper drawing taller than its page
      just below a row's names, each band its own SVG printed whole
      (`break-inside: avoid`), the first leaving room for the heading;
      rivers crossing a cut run off one band and on from the next, with an
      arrowhead at each end (`bandCrossings`) and a "Continues on the next
      page" / "Continued from the previous page" note. A drawing that fits
      prints as one, as before. `report-schematic-print.spec.ts` prints a
      25-gauge main stem (four pages) and checks every name is whole on one
      page, inside its margins, at ≥ 7 pt of type (measured from the printed width, not the word box, whose height is each font's own metric; 2026-09-28).
- [x] **playwright-core is pinned in two places**: `backend/package.json`
      (the worker's renderer) and `e2e/package.json` (`@playwright/test`),
      plus the image tag in `backend/renderer.Dockerfile`. They must move
      together (the Chromium build is tied to the version); Dependabot bumps
      them separately. **Done (2026-09-28, issue #75):** Dependabot's
      `playwright` group bumps backend's and e2e's in one PR, and `pnpm
      check:pins` (`scripts/guards/check_playwright_pins.mjs`, CI's
      workflow-lint job) fails until all five pins agree and are exact
      (those two, `renderer-deps`' package.json and lockfile, and both
      `FROM` tags); a stale image digest fails the renderer image smoke.

## Change history (WP-2.4, issue #28)

- [ ] **Day-first change sentences** (from issue #521, 2026-10-11): History's
      "Edited 2021-10-02 … by hand" and the run comparison's "Fit record: … →
      …" lines still show ISO dates, because they are stored or hashed text
      (`diffInputs`, evidence-pack reproduction compares them). The durable fix
      is structured change data that the UI formats day first, with an
      `ENGINE_VERSION` bump. Trigger: the next engine change that touches
      `diffInputs`.
- [x] **Field-level history affordance** (roadmap WP-2.4 UI, issue #17):
      "Changed 3× · last by Ann, 12 Aug 2026: 40% → 60%" under the node
      sheet's fields, the farm drawer's planted areas and Settings &
      calibration's parameters, linking to History filtered to the field
      (`kind=revision&unit=&q=`). One `GET …/history/fields` per project,
      fetched lazily ([api.md § Field history](./api.md#field-history),
      [ui.md § Field history](./ui.md#field-history)); History's parameter
      filter is now in the URL (`q=`) and applied by the server to
      revisions on every page.
- [x] **`api_key.*` audit kinds are recorded** now that per-project API
      keys exist (WP-2.9, `039_api_keys.sql`): `api_key.created/revoked`,
      and a key's ingest merges carry `actor_api_key_id` (now a foreign key).
- [x] **Auto re-run after an ingest or a feed merge** (WP-2.11,
      `042_auto_rerun.sql`): `series/newData.ts` `onSeriesDaysChanged`
      queues the debounced `rerun` from `mergeInto`, the PUT route and the
      data feeds' ingest. A key's re-run runs as the key's creator through
      `SECURITY DEFINER app_enqueue_rerun` (no job policy for keys); a key
      whose creator was deleted skips it.

## Allocations (WP-3.10)

The first slice (2026-09-26: migration 038, engine `compareAllocations`,
`backend/src/allocations/`, the Allocations tab; [allocations.md](./allocations.md))
stores registered volumes and compares them with a run's modelled use. Left,
from the WP:

- [x] **Engine `allocationMode`** (2026-09-28, engine 1.18.0, issue #72):
      `none` | `cap` | `fullAllocation`, with `RunSummary.allocations`, the
      `allocations` self-check (`checkAllocations`, also in the fuzz's
      invariants) and every run's input carrying the volumes (no names).
      `cap`: each unit's surface and groundwater use per water year within
      its whole-year registered volumes; `fullAllocation`: its demand scaled
      per water year to them, keeping its own seasonal shape (not the
      licence's months, which only the cap applies, below). Warm starts carry
      both ([model.md §2.12a](./model.md#212a-allocations-and-full-allocation-runs-engine--1180-issue-72)).
- [x] **§ 5's other-units total counts units, not holders** (issue #523
      G1 security review, finding 6; round 3 finding G, 2026-10-11, report
      format `evidence-18`, migration 219). § 5's *Other registered users*
      total is now gated on registered users (opaque per-row holder keys,
      `app_allocation_holders`), and each water year's registered volume
      only at 5 or more holders whose rows are in force that year; the
      viewer's per-source totals today and a run's totals per water year
      the same way (`app_allocation_volumes` returns each row's holder).
      Pre-`evidence-18` packs with such a total are refused to a viewer
      kept from the volumes. The folded authorised mix is served as shares
      with no m³ (round 3 H and J). Round 4 (K–P): such a viewer reads
      registered m³ only as today's per-source totals (dominance rule,
      provisional, #92); run years and § 5's other-unit totals carry status
      and modelled use only; each run freezes its rows' salted holder keys
      (`run_allocation_holder`, 219).
- [ ] **Totals read at different times can be differenced** (issue #523
      G1 review finding 6's second half, round 3's accepted residuals).
      Two pack versions' § 5 totals (a unit's rows added or ended between
      them gives their volume), a run's totals before and after an
      allocation is edited, and the folded mix's shares across boards, or
      a frozen mix's share times a later live total. Also: with no dated
      rows, a share times the sum of a viewer's totals estimates a line to
      within 1 % of the mix's total ([security.md § Allocations](./security.md#allocations-popia-minimisation-038_allocationssql)).
      Today's total read on two days differs by the rows that started or
      ended between them (often one holder's). Durable fix: round every
      total a viewer kept from the volumes reads (to a band wide enough that
      one holder's change moves no figure), or add bounded noise per
      release, and coarsen the mix's shares to 5 %. Trigger: before a
      project with outside viewers issues a second pack version, or counsel
      asks for k-anonymity across releases.
- [ ] **Confirm the viewer's status rule** (#523 round 6, provisional:
      a viewer kept from each volume gets no status per water year, only
      one judgement per run whose rows are today's total's all through it).
      Pending the CISO and the D3 privacy review (#92). Trigger: that
      review, or a client asking viewers to see the comparison by year.
- [ ] **Confirm the dominance rule's limits** (#523 O, provisional: no
      holder above 80 % of a total a restricted reader sees, no two above
      90 %; `DOMINANCE_TOP1` / `DOMINANCE_TOP2`, engine
      `allocations/holders.ts`). Since 232 (#523 G8) the same limits also
      withhold the use's catchment series and volume rows from share links
      and applicants (`app_run_use_shown` over the run's supply per holder;
      its SQL literals pinned to the engine's by
      `share/small-catchments.db.test.ts`, so a change moves both). Pending
      the CISO and counsel's D3 review (#92). Trigger: that review, or a
      client's catchment where the rule withholds a total they need.
- [x] **A full-allocation run's per-unit figures give the volume** (issue
      #523 G1 security review, finding 7; real by the model's definition,
      model.md §2.12a: demand is scaled per water year to the registered
      volume, so a unit's demand and supply in `summary.farms`, `users[]` and
      its daily series are its volume). Done 2026-10-11 with finding I
      (below): for a viewer kept from the volumes a cap or full-allocation
      run serves its EWR verdicts and counts only, everywhere it is served
      ([security.md § Allocations](./security.md#allocations-popia-minimisation-038_allocationssql)).
- [ ] **How the cap counts water drawn from a dam boreholes filled.** The
      cap counts every dam draw as surface use, so groundwater pumped into a
      dam and drawn out uses both volumes, where the comparison nets it
      (§2.12). The durable fix is a per-day provenance of stored water (the
      pumped share of each dam's storage) so the cap nets it the same way.
      Trigger: the hydrologist's answer on s21b and the netting (#90).
- [x] **`settings.allocationTolerance`** (2026-09-28, issue #72): the
      comparison's band as a project setting (Settings › Registered volumes,
      default 0.1, pending the hydrologist); `?tolerance=` still overrides it
      for one request.
- [x] **Licence impact board on a full-allocation background** (2026-09-29,
      issue #53 R7, [model.md §2.14a](./model.md#214a-licence-impact-by-year-class-issue-53-r7-engine-and-report)).
      With #116's allocation mode merged, a baseline that is a
      full-allocation run makes the board's step *existing authorised use*,
      and a pair with only one run at full allocation is said so
      (`report/licenceImpact.ts`). Making the pair for an assessor in one
      step is WP-3.11's cumulative assessment (roadmap step 3).
- [x] **WARMS per s21 water use** (2026-09-30, migration 142, engine
      1.59.0, issue #72): the importer reads a water-use code (21(a) a take,
      21(b) a dam's storage), the unit and the frequency, and refuses an
      ambiguous row (no code, two uses, another s21 use, a missing or
      non-annual unit, two storages) rather than guess; a WARMS extract
      without the code column is refused. A 21(b) row is stored as storage
      only and never caps, scales or compares as a take
      ([allocations.md § Importing](./allocations.md#importing)).
- [ ] **A real WARMS extract** to check `HEADER_ALIASES` (the water-use,
      unit and frequency spellings included) against, then XLSX import and a
      column-mapping step for unknown headings. Until then an unknown heading
      is listed as "not read". Trigger: the client sends an extract
      (plan.md questions; DWS supplies extracts on request).
- [x] **Licence conditions** (2026-09-28, migration 103, issue #72):
      `months`, `max_rate_m3s`, `conditions jsonb` on each allocation, in the
      form, the list, the import template and the export, and on the run's
      input.
- [x] **Apply licence conditions in the cap** (2026-09-30, engine 1.37.0,
      issue #72): no supply of a source on a day outside the months of use
      of every allocation of it in force, and at most their maximum rates
      × 86 400 a day (`dailyLimits`); the day's room is the smaller of that
      and what is left of the year's volume, and the `allocations`
      self-check replays both. `fullAllocation` still scales to the volume
      only ([model.md §2.12a](./model.md#212a-allocations-and-full-allocation-runs-engine--1180-issue-72)).
      Whether the months and rate should bind the dam draw or only the
      river-side takes is engine-audit L2 (pending the hydrologist, #90).
- [x] **Say when a licence's months or rate bound, not only the volume**
      (2026-09-30, engine 1.40.0). `RunSummary.allocations` sources carry
      `limitBound` beside `capReached`: per water year the days the limit
      held use back (the source took all its room and the unit went short),
      split into volume used up, maximum rate and outside the months of use.
      A source whose licence states conditions stores `allocation_left_*`
      beside the room. Checked from the columns by `checkAllocations`; shown
      under the picked unit on the Allocations page, in the compare
      endpoint's `capYears`, the summary CSV's *Allocation cap by water
      year* and the evidence report's § 5 ([allocations.md](./allocations.md), [model.md § Which limit
      bound](./model.md#212a-allocations-and-full-allocation-runs-engine--1180-issue-72)).
- [x] **Cite the cap's limit days in the evidence report** (2026-09-30,
      report version `evidence-6`). § 5 carries each cap run's
      `capReached` / `limitBound` per unit and source
      (`EvidenceAllocationSource.capA` / `capB`) and prints them in *What the
      cap held back* ([allocations.md § In the evidence report](./allocations.md#in-the-evidence-report)).
- [x] **Farm view: a farmer's own registered volume** (2026-09-30, issue
      #72): *Your registered water* shows the farm's own volumes a year and
      dam storage in force today beside the season's modelled supply and the
      modelled dam, with "not an entitlement" (`FarmView.registered`; no
      name or registration number). Not blocked by D3, which is about other
      people's names and volumes.
- [x] **D3: who sees registered water use** (2026-10-01, migration 162,
      provisional position, pre-counsel research). Viewers read each volume
      only once an owner switches it on, else totals per water source at 5
      or more registered users; § 5 of the evidence report lists only the
      applicant's own units, the rest as totals (`evidence-15`); a WARMS
      extract needs its reference; Privacy §5 says so
      ([allocations.md § Who sees what](./allocations.md#who-sees-what)).
- [ ] **Share views: allocation totals** (D3 (c), narrowed): totals only, at
      5 or more holders (the share links' `k` rule), never a unit beside a
      volume or a name. Share views show no allocation figure today, so
      nothing leaks; this is the feature, to the rule. Trigger: a client
      asks for registered use on its public page.
- [x] **A capped run's per-unit series gave a viewer the volume exactly**
      (D3; issue #523 security review round 3, finding I). Not a bound, as
      this item first said: `allocation_room_*` on a licence's first in-force
      day of each water year *is* the unit's volume (written for every
      capped source, licence conditions or not), `allocation_left_*` is the
      volume less use so far, and a year the cap binds adds the unit's use up
      to it; a cap's licence-rate warning quoted it too. Any project running a
      cap scenario with a viewer while the switch was off gave every capped
      unit's volume through `…/series`, `…/series/bulk`, `…/day`, the CSV and
      `.xlsx` exports. Done 2026-10-11: for that viewer no allocation series
      on any run, and of a cap or full-allocation run its EWR verdicts and
      counts only (next item), with the withheld ones named (`withheldSeries`,
      `withheld`, `summary.allocations.verdictsOnly`,
      `403 allocation_series_withheld`) and the run pages saying so; such a
      run can't be published; the canary sweep runs a capped and a
      full-allocation scenario run
      ([security.md § Allocations](./security.md#allocations-popia-minimisation-038_allocationssql),
      [api.md § Runs](./api.md#runs)). A viewer's project `model-input`
      still omits the volumes (RLS), so a fit they run in a cap project runs
      uncapped: by design.
- [x] **A cap or full-allocation run's catchment totals less the units
      shown** (D3; issue #523 finding I, round 4, High). The water balance
      less the units still shown gave a bound unit's volume exactly, and the
      evidence report's per-unit sections, a pre-213 published cap run's
      farm view and an outlook on such a base gave the same. Done
      2026-10-11, the operator's durable option, tightened after round 5
      (a gauge's inflow less a dam-less unit's share of the natural flow gave
      its supply exactly; the licence-impact boards' waterfalls gave use
      totals): of a cap or full-allocation run a viewer kept from the
      volumes reads an allowlist of EWR verdicts and counts only, no series,
      volume, unit figure or use total, on every route that serves runs
      (yields included); on every report the boards give verdicts only;
      such a run can't be published or start an outlook, and an older one's
      farm preview and outlook are withheld from that viewer
      ([security.md § Allocations](./security.md#allocations-popia-minimisation-038_allocationssql)).
      Nothing is left as an accepted flow differencing. The modelled use
      on `GET …/runs/:runId/allocations` for such a run (round 5, finding 3)
      is fixed on `fix/523-g-holder-totals`. Still to do by the operator: the
      read-only check `pre-213-cap-runs` in production, tracked under
      [§ Blocking releases](#blocking-releases-operator).
- [x] **Registration numbers in History** (2026-10-03): viewers read
      `allocation.created/changed/deleted` with `registrationNo` (a "unique
      identifier", POPIA s1) and `allocation.created` with the volume. Done:
      the History reads every event's subject through `app_audit_subject`
      (190), which leaves both out for a reader who can't read the
      allocation rows (a viewer while `allocations_viewer_units` is off);
      `changes-since` gave that viewer the run's volumes as "removed" lines,
      now it compares neither side's; the data-subject export leaves both out
      of every allocation event (`withoutAllocationIdentifiers`). Share
      views, packs and mail carry no audit event
      (`allocations/history-viewer.db.test.ts`).
- [x] **Dam capacity vs registered storage** (2026-09-30, issue #72): the
      comparison's `storage` carries the difference and a status banded like
      a year's use, and the Allocations page says it in words.
- [ ] **Dam filling vs registered storage** (s21b): whether filling a dam
      from the river is also a s21(a) take, and so how the comparison and the
      cap count it. The comparison counts supply from the farm's own dam as
      abstraction. Pending the hydrologist (issue #90).
- [x] **POPIA**: allocations and holder names in the data-subject export
      (2026-09-26). `GET /auth/me/export` lists, per linked farm, the
      allocations matched to it with the holder name (what RLS already lets
      the farmer read). Never matched by name to an account: names aren't
      unique ([security.md § Allocations](./security.md#allocations-popia-minimisation-038_allocationssql)).
- [x] **Evidence pack and chart** (2026-09-29, issue #71): the evidence
      report's § 5 *Registered water use* (the over/under-use chart, the
      per-unit and per-year comparison, each run's own volumes and mode),
      the fixed page-1 row *Registered vs modelled use* and its flag
      ([allocations.md § In the evidence report](./allocations.md#in-the-evidence-report)).
      The issued pack (WP-3.14) freezes the document, so it carries § 5 once
      the pack lands.
- [x] **Over/under-use chart on the Allocations tab** (2026-09-29, issue #71
      follow-up): the report's `UsePlot`, moved to `allocations/` and shared,
      heads the tab's *Every hydrological unit and water year* for the
      compared run (drawn at its box's width, labels on their own line on a
      phone, the first ten rows until Show all), and both charts carry a
      screen-reader description counting the whole years above the band
      ([ui.md § Allocations](./ui.md#allocations-taballocations)).

## Fast catchment onboarding (WP-4.10)

The first slice (2026-11-01, PR feat/fast-catchment-onboarding): New
project's **Guided, from the map** default and the empty Summary's card open
the Map's Start sheet; the boundary step says when delineation is off; the
data to-do list (`map/startData.ts`) carries on past the first run to the
fit and a run with it, with the EWR and a direct link to the first unit's
land-cover proposal ([roadmap step 4 § WP-4.10](./roadmap/step-4-platform.md#wp-410-fast-catchment-onboarding)).
Left, from the WP:

- [ ] **WR2012 file importer** (`POST /projects/:id/import/wr2012`,
      `backend/src/onboarding/wr2012.ts`: the quaternary spreadsheet and
      naturalised-flow file the user downloaded, values only, ≤ 10 MB;
      MAP, area and A-pan into the settings, several quaternaries summed by
      area; the naturalised flow into the WR2012 check as a comparison).
      Needs the committed synthetic WR2012-shaped fixtures and the monthly →
      daily volume test. Today the WR2012 check is proposed from the loaded
      quaternary dataset only (allowed in production since the operator's
      decision of 2026-11-02). Trigger: a client with WR2012 files in hand
      beyond the quaternary values, or the WRC's written permission (D5).
- [ ] **DWS quality codes as per-value flags.** DWS feeds and the gauge
      record store exist (`feeds/fromGaugeRecord.ts`, `pnpm import:dws`, the
      nearest-gauges proposal); the WP's mapping of DWS quality codes into a
      `flags` array beside each `time_series` value array (generalising
      WP-1.32's `filled` mask) is not built. Trigger: the first real DWS
      record with suspect codes in a calibration window.
- [ ] **Farms from a CSV template** in the guided flow (planned-work
      "Spreadsheet templates"): today units come from boundaries on the
      map or typed on the Network.
- [ ] **Org crop library and project templates** (`crop_library`,
      `project_template`, "Save as template", `/orgs/:id/crops`,
      `/orgs/:id/templates`). Blocked on WP-4.1 (organisations). Today crop
      factors come from Load crop factors.
- [ ] **First-login tour** over the synthetic example catchment (6–8
      steps, in-house, dismissible, keyboard-accessible,
      `app_user.settings.tour_done`). The example itself is built (#286).
- [x] **An ET₀ feed proposed from the boundary in the to-do list.** The
      `agera5_et0` feed source exists (Data feeds), but the list's
      Evaporation item linked only the A-pan row and Evaporation from the
      map. Done 2026-11-24: under a monthly PE row (the only place GR4J
      reads it) the list has an optional **Daily ET₀ from the boundary**
      item (`startData.ts`), whose `?feed=agera5_et0` link opens Data feeds'
      attach card on the AgERA5 source and the boundary, its proposal
      focused (`askedFeed`, `DataFeedsPanel.svelte`; ui.md § Data feeds).
- [ ] **The timed usability test** with the hydrologist (≤ 4 hours from an
      empty project to a calibrated run on a real, uncommitted catchment):
      the WP's acceptance. Operator to schedule.

## Catchment map (issue #288)

Phases 1–2 of WP-3.12 landed (2026-10-01: migration 152, `backend/src/geo/`,
the Map tab, Settings → WR2012 check → Propose from the map;
[maps.md](./maps.md)). Left, from the WP and the issue:

- [x] **Shapefile import** (2026-11-02, with KML and KMZ; the client's
      hydrologist confirmed it): zipped `.shp`/`.dbf`/`.prj` parsed in the
      browser (the app's own `.shp` reader and `parsedbf`; `shpjs` would
      have brought all of proj4), reprojected from the `.prj` with proj4 (Lo zones,
      UTM; an unreadable `.prj`, a missing one in metres and a datum with no
      shift refused), KML/KMZ with `@tmcw/togeojson`, then sent as GeoJSON
      through the unchanged server checks. The zip-bomb tests and the "Lo
      projection within 0.5 %" acceptance test are in
      `map/upload/upload.test.ts` ([maps.md § Shapefiles and
      KML](./maps.md#shapefiles-and-kml)).
- [x] **Production basemap** (2026-10-02, PR feat/infra-map-data): the
      tiles bucket and the same-origin `/tiles/*` behaviour
      (`infra/map_data.tf`, `s3_cloudfront.tf`: cached, its own OAC, the
      `tiles_range` function letting an archive through only by one range of
      at most 2 MiB, the cost bound), the three `PUBLIC_TILES…` variables
      through `deploy-frontend.yml` behind a gate that takes only same-origin
      `/tiles/` paths, and delineation's DEM (`delineation_dem`: `DEM_URL` on
      the API and its role's read of `tiles/terrain.pmtiles`, refused on an
      API Lambda under 1 024 MB or 25 s). CSP unchanged. Tracing a dam's
      water occurrence followed the same pattern (#326 C2: `dam_trace_water`,
      `WATER_URL` and the read of `tiles/water.pmtiles`). What's left is the
      operator's (uploading, the variables, the tfvars:
      [deployment.md § Map tiles](./deployment.md#map-tiles)) and the item
      below.
- [x] **The licence sentences the map's production data waits for**
      (operator + legal text; maps.md § Sources): the Copernicus WorldDEM-30
      liability sentence (Art. 6(c): "The organisations in charge of the
      Copernicus programme by law or by delegation do not incur any liability
      for any use of the Copernicus WorldDEM-30") and HydroSHEDS' Exhibit B
      statement are done (2026-10-02, on the public Data sources and credits
      page, `/data-sources`), and so are the terms' end-user protections for
      HydroRIVERS (2026-10-03: Terms §9's clause on map data licensed to us,
      no stand-alone redistribution, no reverse engineering; `LEGAL_VERSION`
      2026-10-03, legal-status.md). `scripts/release/map-data-gates.mjs`
      refuses `PUBLIC_TERRAIN_URL` and a `rivers` load until the sentences
      are in `frontend/src`'s legal text (rivers: the Exhibit B statement and
      the §9 clause); they are, so what is left is the operator's at deploy time: uploading `terrain.pmtiles` (which the
      `/tiles/*` behaviour then serves to anyone) and `delineation_dem` are
      the operator's to do only after the Art. 6(c) sentence is live
      (Terraform can't see the frontend, and the upload is outside it). Trigger: the first deployment that wants the relief,
      Delineate or the River network layer.
- [x] **Loading the quaternary dataset in production** (2026-10-02, PR
      feat/infra-map-data): the production path for every reference dataset
      is built (the migrate Lambda reads one file from the private reference
      bucket, hash-checked, through `load-reference.yml` in the `production`
      environment; [deployment.md § Reference datasets](./deployment.md#reference-datasets)).
      It refused `quaternaries` by name while the WR2012 decision below was
      open. Done 2026-11-02 with that decision: the Sources rows say allowed,
      the kind is in `REFERENCE_KINDS` (`geo/referenceLoad.ts`, reading the
      GeoJSON `pnpm import:quaternaries … --out` writes), `LOADABLE`
      (`scripts/release/map-data-gates.mjs`) and the workflow's choices, and
      `reference_load` takes the kind (309). The operator's download and
      the workflow run are deployment.md § Reference datasets, The
      quaternary dataset.
- [x] **Decision: WR2012's licence terms** (operator; maps.md § Quaternary
      dataset, roadmap Step 4 D5). **Decided 2026-11-02 by the operator:**
      both the DWS quaternary outlines and the WR2012 reference values may
      be used in production, on the publishers' published terms. Read the
      same day and quoted in maps.md § Sources and
      legal/map-data-licences.md § 3.3d: DWS's terms for its digital spatial
      data say it is "in the public domain" but supplied "without
      distribution rights" and "may not be sold in any form (value added or
      not)"; the WR2012 site publishes no licence, and its disclaimer
      reserves its authors' copyright. Neither has a clause allowing
      commercial use in so many words, so the basis is the operator's
      decision, not an open licence. Still never committed (the repo is
      public). Written confirmation from the WRC and DWS would turn the
      decision into a licence; record it in § 3.3d if it comes.
- [ ] **Decision: the DWS station catalogue's licence** (operator; maps.md
      § Sources, issue #326 B-gauge, decision D-B). The Verified data pages
      answer 403 outside South Africa, and DWS's information pages restrict
      use to "academic, research or personal purposes". Ask DWS Hydrological
      Services in writing whether station metadata may be reused in a
      commercial service; until then the nearest-gauge proposal reads only
      the synthetic list. On a yes: record it in the sources table, load the
      catalogue with `pnpm import:gauge-stations`, and allow the
      `gauge-stations` kind on the production path (`geo/referenceLoad.ts`,
      `scripts/release/map-data-gates.mjs`, the workflow's choices), which
      refuses it until then.
- [ ] **Decision: DWS evaporation station records** (operator, through the
      client's hydrologist; issue #646 item 6, the hydrologist's F5; maps.md
      § Evaporation stations, data-sources.md § dws-evaporation). DWS's
      permission recorded 2026-10-28 covers verified daily **flow** only.
      The request is drafted in
      [legal/dws-evaporation-request.md](./legal/dws-evaporation-request.md).
      Ask DWS (GeoRequests@dws.gov.za, through the hydrologist, as for flow)
      to extend it to the verified daily pan evaporation of weather stations
      (`E` codes, Class-A and Symons) near the client's catchment, stored and
      shown as results in the tool, and request those stations' records and
      the area's station list (`WMA*_Met.pdf`). Until then the Calibration
      page's Evaporation stations reads only the synthetic stations, and
      production refuses the `evaporation-stations` load (the gate's
      `LOADABLE` and `REFERENCE_KINDS`, `blocked`). On a yes: record the
      permission in data-sources.md § dws-evaporation and the maps.md
      Sources row (allowed), add a file shape and a loader branch to
      `geo/referenceLoad.ts` (reading `evaporationStationRecords` into
      `replaceEvaporationStations`, `geo/loadEvaporationStations.ts`), add
      the kind to `LOADABLE` in `scripts/release/map-data-gates.mjs` and to
      `load-reference.yml`'s choices, and check the reader
      (`geo/dwsEvaporation.ts`) against a real reply first: it is built on
      the flow page's layout, since DWS's evaporation page could not be read
      from outside South Africa.
- [x] **Decision: the Lynch (2004) MAP grid's licence** (operator; maps.md §
      MAP grid, § Sources, decision D-B). Decided 2026-11-08: the operator
      accepts the licence risk ("i accept the risk") for the WRC Atlas's
      grids, the Lynch (2004) MAP grid and the A-pan equivalent grid, as for
      the WAAS surface. This is an operator's decision, not a finding that
      the use is licensed (its portal lists CC BY-SA 4.0 and "No License
      Provided" at once); legal/map-data-licences.md § 3.3e. Built:
      `Lynch-2004` is allowed in `REFERENCE_KINDS['map-grid'].datasets` and
      the release gate's `DATASETS`, with the Atlas's citation as its credit
      (`/data-sources#lynch-map`, "MAP grid: Lynch (2004), WRC Atlas" on the
      map); `Atlas-Apan-2007` is the one A-pan grid `evaporation` loads
      (`kindDatasets.apan`, the gate's `APAN_DATASETS`), built from 12 monthly
      ASCII grids with `pnpm import:evaporation --apan-asc`. Written terms
      from the WRC would still settle it: record them in § 3.3e if they
      arrive. Any other provincial surface stays blocked, with its own owner.
- [x] **Load the WRC Atlas grids in production** (operator; the client's
      request for CCWR's MAP and A-pan grids; deployment.md § Reference
      datasets, The WRC Atlas grids; issue #755). Done 2026-11-09: the
      Atlas of Agrohydrology 2008 zip is kept as received under
      `originals/atlas/` in the reference bucket; `Lynch-2004` (map-grid,
      `load-reference.yml` run 42652406631) and `Atlas-Apan-2007`
      (evaporation, run 42724528292, no period: the Atlas states none) are
      loaded whole, for the country, and the operator checked both in the
      app (the Map's layers, Demand's CCWR A-pan proposal). There is no
      S-pan load: the Atlas has no S-pan grids (#738 step 1), so that option
      was removed (migration 318); the client is still to say which S-pan
      product they meant (#738).
- [ ] **Compare the Atlas grids with what the project uses** (the client's
      hydrologist). Missing: the Lynch (2004) MAP grid against the WAAS
      surface and the typed unit MAPs, and the Atlas A-pan against WR2012's
      per-quaternary A-pan and any nearby pan station, so the choice of
      source is a recorded one. Trigger: before the units' MAP or the A-pan
      row is switched to an Atlas grid for a reported run.
- [ ] **Cite the Atlas A-pan's section.** Missing: the section number of WRC
      Report 1489/1/06 the A-pan grid comes from, in `ATLAS_APAN_ATTRIBUTION`
      (backend geo/evaporationGrid.ts) and `ATLAS_APAN_STATEMENT`
      (frontend dataCredits.ts), changed together. Trigger: whoever next has
      the report open. Searched 2026-11-25 (#828): two papers that cite the
      Atlas give it as **Section 13.2**, "A-pan equivalent reference
      potential evaporation" (Schulze and Maharaj 2007), which fits the MAP
      grid's Section 6.2, but no primary source could be read: the WRC site
      search finds nothing, the Water Research Observatory's 2008 zip needs
      an account, and the online copies are the 1997 Atlas (WRC TT 82/96,
      numbered differently). To close it: open Section 13.2's heading in the
      Observatory's zip (with a login) or the report's contents in the WRC
      Knowledge Hub in a browser, then change both strings, the tests that
      pin them (`referenceLoad.test.ts`, `mapLayers.test.ts`, the legal and
      map-layers e2e specs) and maps.md, data-sources.md and
      legal/map-data-licences.md.
- [ ] **Load the Southwestern Cape MAP surface in production** (operator;
      issue #560; deployment.md § Reference datasets). The code allows it
      as dataset `WAAS-SWCape-2007`; nothing is loaded yet, so production's
      WAAS 2007 MAP layer and *MAP from the grid* have no grid. Steps: cut the
      grid to the client's area with `pnpm import:map-grid … --bbox … --out`,
      upload it to the reference bucket, run `load-reference.yml` with
      `kind=map-grid`. Then, in the app, check the typed unit MAPs against it
      with *MAP from the grid*, and read it at the rain station for the gauge
      MAP once the station's coordinates are known. Trigger: the first
      backend release that carries migration 238 (the loader runs in the
      migrate Lambda that release ships).
- [ ] **HydroRIVERS in production** (issue #345; maps.md § River network,
      § Sources). The licence allows commercial use (checked 2026-10-01),
      on two conditions, both met. The HydroSHEDS Exhibit B statement
      (2026-10-02): the public Data sources and credits page
      (`/data-sources`) carries it, and the map's attribution control
      credits HydroRIVERS, linking there, while its reaches are drawn. The
      end-user protections the agreement asks for (2026-10-03, § 2.1.2 and
      § 2.1.3): Terms §9's clause on map data licensed to us (no stand-alone
      copying or distribution, no reverse engineering; the licensors keep
      ownership and give no warranty), pre-counsel wording, `LEGAL_VERSION`
      2026-10-03 (legal-status.md). What is left is loading it with
      `load-reference.yml` (kind `rivers`, built 2026-10-02; its gate checks
      both texts are in the legal text).
      Trigger: the first deployment that wants the River network layer.
- [ ] **Decision: DWS 1:500 000 rivers' licence** (operator; maps.md §
      Sources, issue #345, D-B). Its page answers 403 outside South Africa
      and DWS's published wording is non-commercial, so HydroRIVERS is used.
      Ask DWS in writing only if hydrologists want the national 1:500 000
      set itself (#90 Q23 asks the client whether OSM's rivers already do).
- [ ] **Contributor-owned features** (WP-3.3 × WP-3.12): `map_feature.scenario_id`
      so an applicant places their own scenario's features, with the RLS
      the WP describes. Today only editors write; farmers and applicants
      read (RLS) but no route serves them.
- [x] **Feeds from the boundary** (WP-2.10 × WP-3.12, S): done in issue
      #326 B-rain (2026-10-01): Settings → Data feeds → **Use the catchment
      boundary** proposes the CHIRPS cells the boundary covers, weighted by
      the share of each inside (exact clipping), and an owner applies it
      ([maps.md § Rain from the boundary](./maps.md#rain-from-the-boundary)).
- [x] **Re-read a feed's record over new cells** (WP-2.10, M; found in #326
      B-rain; done 2026-10-31, `296_feed_area_replace.sql`): new cells under
      a record a gridded feed (`chirps`, `agera5_et0`) wrote are refused
      (409 `series_area`) unless the owner confirms an **area replacement**
      (`replaceSeries: true`, `replace_series_from` `area:…`): the feed
      backfills its whole record over the new cells into `feed_stage` from
      its first own day and the ingest swaps it in once caught up, replacing
      only its own days (a person's days and hand edits stay; the reference
      ET product days are rebuilt from the stage), the old values kept as a
      `feed_replace` revision; withdrawing puts the old cells back. The
      boundary's **Replace** goes through the catchment feed that writes the
      default series, and **Rain for each unit** re-reads a redrawn parcel's
      record (`replace`). Also fixed: an `agera5_et0` feed was never caught
      up, so it fetched again a minute after every fetch
      ([architecture.md § Data feeds](./architecture.md#data-feeds)).
- [x] **Drawing polygons on the map** (D9 (b)): superseded by issue #326
      C1 (2026-10-01): editors draw polygons and lines, place points by
      click, and reshape them, with paste-a-shape and keyboard placement as
      the non-pointer paths ([maps.md § Drawing](./maps.md#drawing)).
- [x] **Dam polygons → the full-supply area** (2026-10-01, issue #326
      B-dams): a dam polygon linked to a unit proposes its area as the dam's
      `damAreaFullM2` on Dams → Proposed from the register and the map, with
      Use and a model revision naming the polygon ([maps.md § Dams from the
      register and the map](./maps.md#dams-from-the-register-and-the-map)).
      What stays open is the rest of the curve: a polygon gives one point
      (the area when full), not the area–volume shape below it, which needs
      a survey or a DEM (the "A resized dam follows its own area–volume
      relation" item, and B-delineate's DEM).
- [ ] **Decision: the DWS register of dams' licence** (operator; maps.md §
      Sources). The Dam Safety Office's List of Registered Dams and its
      Google Earth overlay state no licence, and DWS's data terms elsewhere
      restrict use to academic, research or personal purposes. The dam
      proposals are built and tested against the synthetic register; ask
      DWS (Dam Safety Office) for written permission for commercial use
      before a client deployment loads the real list. Trigger: the first
      client who wants register capacities proposed.
- [x] **Sub-catchments at every dam and abstraction point** (#326
      B-delineate's stretch): built with C3, start a catchment from the map
      (migration 178, `delineation/subcatchments.ts`,
      design/start-from-map.md). One routed window, each unit's incremental
      area with its holes, the order from the D8 tree.
- [x] **Sub-catchments for a model that already has nodes** (#326 C3):
      done 2026-10-02 (PR feat/326-start-followups, migration 182):
      **Divide the model** on the Map proposes each linked unit's own area,
      drains-into and runoff to its dam from the same partition, beside its
      current values, each taken only when ticked; a value changed since
      the proposal is refused, never overwritten
      (design/start-from-map.md § Dividing a model that has nodes).
- [x] **Each proposed unit's outline told apart on the map** (#326 C3):
      done 2026-10-02 (PR feat/326-start-followups): each piece drawn on
      its own, tinted, with its number as a badge (no glyphs needed); the
      sheet's cards carry the same number and are the key; a card with the
      focus or the pointer lights its piece, and a piece clicked on the map
      opens its card (design/start-from-map.md § Each unit's piece on the
      map).
- [x] **Intermediate gauges in a model started from the map** (#326 C3):
      done 2026-10-02 (PR feat/326-start-followups): a gauge other than the
      outlet is a gauge node in the order by default, partitioning like a
      water user; a division can add an unlinked gauge as a new gauge node
      (design/start-from-map.md § Gauges as nodes).
- [x] **The elevation model's channels from the tiles pipeline** (issue
      #374 item 3, maps.md § The elevation model's channels, Precomputed):
      built 2026-11-02 (PR feat/precomputed-dem-channels).
      `backend/scripts/channels-build.ts` runs the route's own `channelTile`
      over a region into `channels.pmtiles` (gzip JSON per 0.2° tile, not
      vector tiles: the exact lines a click snaps to, no new dependency),
      `pnpm dev:tiles:channels` builds and serves it locally, and with
      `PUBLIC_CHANNELS_URL` set the layer reads tiles from it, falling back
      to the route per tile (outside the region, unreadable file, another
      DEM's fingerprint). What remains is the operator's: build it from the
      production `terrain.pmtiles` and upload it (deployment.md § Map tiles,
      on the rollout tracker #618), then set the repository variable.
- [ ] **What the precomputed channels allow next** (maps.md § The
      elevation model's channels): with tiles costing a byte range, (a) the
      0.35° view limit (`CHANNEL_VIEW_MAX_DEG`, sized for on-request CPU)
      could widen to ~1° while the file serves the view, and (b) the DEM
      rivers layer could be offered to viewers (the file is public map data;
      today `demRiversOffered` needs an editor's delineation check, and the
      route is editor-only). Both change what users see, so they wait for
      the operator's call. Trigger: the production file uploaded and
      `PUBLIC_CHANNELS_URL` set; or a viewer or hydrologist asking for wider
      DEM rivers.
- [x] **Delineation of catchments larger than about 100 km across**
      (2026-10-03, branch wip/r2-delineate-job; design/delineation.md §
      Where it runs): a click still at the edge of the request's window
      goes to a `delineate` job on the worker (191_delineation_request), the
      same code with windows up to 6 144 cells (about 200 km) in its 300 s,
      the worker at 2 048 MB with `delineation_dem` on; the Map waits for it
      and decides the proposal as any other. Past 200 km it is still
      refused, not cut off. (Sub-catchments from clicks don't use it: a
      click past the window is an inflow point, maps.md § Sub-catchments
      from clicks.)
- [x] **Delineate's windows and the DEM's edge** (persona-hydrologist
      findings 1, 2 and 6, issue #390; `delineate-6`, branch wip/r3-windows;
      design/delineation.md § Method 2 and 9): a river the window cuts grows
      the window instead of falling back to a gully, each larger window is
      placed over the catchment rather than centred on the click, and
      missing DEM data is the data's edge instead of a sink beside it.
      Measured with `scripts/research/snap-outlets.ts`
      (design/delineation-snapping.md § Outlets of quaternaries).
- [x] **Start, Divide and Sub-catchments still routed centred windows that
      never grew for a cut river** (finding 1's third bullet; `start-12`,
      branch wip/r3-windows, design/start-from-map.md § step 1): once
      `start-7` gave the gauge outlet its reach's area, `delineateUnits`
      reuses `windowOrigin` and `cutChannel` for its outlet (a gauge or the
      lowest click), and a cut click keeps `unmatched` unless its reach is
      larger than the routed square.
- [x] **The worker's first window lost the request's aim** (code review of
      round 3): the request stores where its last window cut the
      catchment (`delineation_request.aim`, 191) and the job's first window
      is placed over it, rather than centred on the click again.
- [x] **Loading the register of dams in production** (2026-10-02, PR
      feat/infra-map-data): the reference-dataset path is built and refuses
      `dam-register` while the register's licence decision above is open; on
      a yes, allow the kind as for the quaternaries.
- [x] **Loading the land-cover grid in production** (2026-10-02, PR
      feat/infra-map-data): `pnpm import:land-cover … --out <file>.json.gz`
      pre-summarises the WorldCover tiles on the operator's machine, and
      `load-reference.yml` (kind `land-cover`) loads that file into RDS
      through the migrate Lambda: one operator path for every reference
      dataset, the licence-blocked kinds refused by name
      ([deployment.md § Reference datasets](./deployment.md#reference-datasets)).
      Show the WorldCover attribution with any figure served.
- [ ] **Decision: SANLC's licence** (operator; maps.md § Sources, issue
      #326 B-landcover, decision D-B; issue #618 step 8b). South African
      National Land Cover gives crop classes WorldCover lacks, but the
      earlier release's GEOTERRAIMAGE licence is CC BY-ND with no commercial
      resale and no competing products, and DFFE's e-GIS pages (the
      2018–2022 terms) refuse connections from outside South Africa. Its
      orchard and vine classes are **built** (issue #604 R5-D, maps.md
      § Orchards and vines from SANLC: migration 259, `pnpm
      import:crop-types`, a synthetic grid in dev, CI and e2e) and refused
      in production (`REFERENCE_KINDS['crop-types']` blocked, the release
      gate too), so the live site shows none. Read the EGIS terms (or ask
      DFFE in writing) whether SANLC 2018 and 2022 may be reused, with
      derivatives, in a commercial service. On a yes: record them in the
      Sources table and `docs/legal/map-data-licences.md`, set the kind
      `allowed` with its file pattern and a loader branch in
      `geo/referenceLoad.ts` (`cropTypesFromJson` into
      `replaceCropTypeDataset`), add it to `LOADABLE` in
      `scripts/release/map-data-gates.mjs`, and load the `--out` summary
      through deployment.md § Reference datasets. On a no: drop the kind and
      leave the synthetic grid as the tests' only data. Trigger: the EGIS
      terms read (#618 8b), or a licence applicant asking for new plantings.
- [x] **Loading the evaporation grid in production** (issue #326 B-evap,
      2026-10-02, PR feat/evaporation-production-load): `pnpm
      import:evaporation <years> --dataset <label> --out <file>.json.gz`
      averages the reduced dPET years into the grid of monthly means on the
      operator's machine, and `load-reference.yml` (kind `evaporation`)
      loads that file into RDS through the migrate Lambda
      ([deployment.md § Reference datasets](./deployment.md#reference-datasets)).
      Only a reference-ET grid loads (an A-pan grid's source has no allowed
      Sources row); its caps are 32 MiB uploaded, 64 MiB unzipped. The
      dPET/ERA5-Land attribution is stored on the dataset row and shown
      under every proposal; its credit on the /data-sources page waits for
      that page (PR #354).
- [x] **One shell for the map-proposal panels** (found in #326 B-evap's UI
      review). Done: `components/proposals/ProposalPanel.svelte` draws the
      frame (heading, intro, controls, the live notice that takes the
      keyboard after a Use, the `aria-busy`/`data-ready` body, the failure
      with Try again) and `ProposalNoDataset`, `ProposalSynthetic` and
      `ProposalSource` the shared alerts and citation; land cover, the dams
      and evaporation each keep their data, rows, Use and words. Pinned
      first by `e2e/tests/proposal-panels.spec.ts` (each panel's failure
      and Try again) and each panel's own spec, which now also checks the
      focus move after a Use for land cover and the dams. A new proposal
      panel starts from `ProposalPanel` (ui-playbook.md § 4).
- [x] **Decision: WR2012's evaporation, and an A-pan source** (operator;
      maps.md § Sources, issue #326 B-evap, decision D-B). **Decided
      2026-11-03:** the operator extended the 2026-11-02 WR2012 decision to
      its evaporation values, and supplied the WRSM2000 network
      configurations for WMAs 16–19, whose irrigation modules give A-pan
      per quaternary directly (no S → A factors needed). Built as Model
      settings → Demand → A-pan from → WR2012 Pitman configuration (maps.md
      § WR2012 evaporation by quaternary). The original note: The map proposes
      reference ET (dPET) as GR4J's PE, never as A-pan, so demand and dam
      evaporation still take the A-pan row typed from WR90/WR2012 or a
      station. WR2012's evaporation (S-pan per quaternary) is blocked with
      the rest of WR2012 (the WR2012 decision above) and is S-pan, which
      would need the hydrologist's S-pan → A-pan factors; no open A-pan grid
      passes D-B (Global-AI_PET v3.1 is non-commercial, WaPOR's RET is CC
      BY-NC-SA, ERA5-Land's `pev` is known to be wrong). On a WRC yes:
      convert WR2012's S-pan to A-pan with stated monthly factors, keyed
      per quaternary (a quaternary-keyed variant of the grid, or
      rasterised to it), load it as kind `apan`, and record it in the
      sources table. Trigger: the WR2012 decision, or a hydrologist asking
      for the A-pan row from the map.

- [x] **Divide and start: a piece's area from its cells, not its simplified
      outline** (2026-10-03, `start-6`). Every area in `delineateUnits`
      (each piece, the rest, the catchment, a no-land unit's total) is now
      summed from the partition's cells, each at its own area on the WGS84
      ellipsoid (`cellRowAreaM2`: R_q² · Δλ · Δ sin β, exact for a Web
      Mercator cell and the measure `geo/area.ts` uses), so the pieces and
      the rest add up to the catchment exactly (they fell 0.07 % short on
      the three-dam probe, 0.51 % on the persona's divide). The outline stays
      simplified for the map; the saved parcel stores the cells' area as
      `area_m2`, so the unit's area equals its parcel's. Splitting such a
      parcel checks the parts against the outline's own area, and "area from
      the map" names the cells in its revision reason.
- [x] **Rerun the gauge experiment after the persona's delineation fixes**
      (issue #390 part 1, 2026-10-03, design/delineation-snapping.md §
      Gauges, Rerun after the persona's fixes). The harness now follows the
      request's windows into the worker's, answers a larger-channel refusal
      both ways, and runs Start with the gauge as its outlet. Below 10 000
      km² failures fell from 140 to 34 of 380; 1 000–10 000 km² went from
      14 % to 88 % within ½–2×, main stems from 0 to 19 of 66. The run also
      found the HTTP DEM reader failing on a kept-alive socket closed during
      a long routing (fixed: the read is sent once more). New classes, below.
- [x] **The larger-channel question suggests the wrong river at gauges**
      (new in the gauge rerun). **Obsolete (issue #472, 2026-10-09):** rules
      3 and 4 are gone; the offer now comes only from the DEM's own 100×
      channel, never a mapped reach's. When a click sits on a DEM channel of its
      own and the nearby reach's matching channel is offered (place.ts
      rules 3 and 4), "Use that channel" was wrong at all 13 such gauges
      and "Keep my point" right at 11: the reach was mostly another stream
      (its area outside ½–2× of the published one at 9 of 11). The silent
      error of finding 4 became a question whose primary button is the
      wrong answer. Durable fix: when the click is on a channel of its own
      and the reach is beside it, not under it (rule 3), make "Keep my
      point" the primary answer and say the mapped line may be another
      stream, quoting both areas; keep "Use that channel" primary only for
      rule 4's gully. Trigger: the next placement round, with a test on the
      synthetic DEM's tributary beside the river.
- [x] **Start and Divide have no worker** (new in the gauge rerun). Start
      places a gauge outlet as Delineate does (where both are right they
      agree within 5 % at all 301 stations), but routes at most 3 072
      cells, so it refuses `too_large` 48 of 129 gauges of 1 000–10 000 km²
      that Delineate proposes through the worker. Durable fix: hand a Start
      or Divide plan cut at its last window to a worker job, as Delineate
      does (delineation_request with a plan kind, the same aim). Trigger:
      a client catchment over about 1 000 km², or a Start refusal reported.
      **Done (#646 item 3, 2026-10-28):** migration 272 gives
      `delineation_request` a plan kind; the `delineate` job routes a plan
      with windows up to 6 144 cells (`jobs/handlers/delineate-plan.ts`).
      A Start too large for the request answers at once with the plan a
      server without a DEM makes (the hydrologist's review F11), which the
      routed one replaces while open; a Divide waits for the worker
      (maps.md § Start from the map). Locally without a worker (`pnpm
      dev`), a Start keeps that quick plan and a Divide waits.
- [x] **No caveat on a gully snap with no reach within 1 km** (finding 7's
      other half, still open after the gauge rerun). **Obsolete (issue #472,
      2026-10-09):** a point now goes only on a cell with 1 km² or more
      draining through it, else it is refused. A click more than
      1 km from any HydroRIVERS line has no reach, so nothing raises the
      *unmatched* caveat: 4 gauges so placed snapped into gullies under
      1 km², accepted silently. Durable fix: with no reach, warn when the
      snapped cell drains under ~1 km² ("almost nothing drains here: is
      this on the river?"), or offer the largest channel within 2.5 km.
      Trigger: the next placement round.
- [x] **Ask whether a dam is on its river or off it** (the hydrologist's
      review finding 9, fixed in `start-10` for the common cases; the
      durable fix 2026-10-03, branch wip/r5-off-channel-dam). A dam
      polygon's card on the map asks its **Siting** (194
      `map_feature.dam_position`: not said, on the river, off-channel),
      and Start and Divide place it by that (`damOutflow`'s `position`,
      `offChannelOutflow`): off-channel at its own outflow, no cell
      carrying 100× the outline's cells taken, so a long dam lying along
      the river no longer takes the river's catchment; on the river at the
      river's cell. Unset keeps the outline's rule (still `start-12`); the
      method names a marked dam only when one is marked (maps.md § Start
      from the map).
- [x] **Take a dam's siting into its unit** (from the siting fix above;
      2026-10-03, branch wip/r5-off-channel-dam). Start and Divide propose
      a marked dam's *Upstream inflow to dam* (0 % off-channel, 100 % on
      the river) as a tick, and its runoff tick takes the dam's own share:
      off-channel, the unit is the river's reach where the dam's own
      outflow joins it and the share is what drains to that outflow ÷ the
      unit's area (model.md §2.7 K and M; River to dam fills it); on the
      river, 100 %. Unmarked dams propose what they did (`damShares`
      absent). maps.md § Start from the map.
- [x] **Show a dam's siting beside its Upstream inflow to dam** (from the
      fix above). The map's siting reaches the model only through a Start
      or Divide tick; the Network editor's *Upstream inflow to dam* field
      (`network/fields.ts`), where the share is edited by hand, doesn't
      show the map's siting, and nothing says when the two disagree (a dam
      marked off-channel whose share is typed back to 100 %). Not on the
      Dams page: it doesn't show the share at all. Durable fix: return each
      linked dam polygon's `damPosition` with `GET …/map/linked-nodes` and
      show it in the field's hint, with a warning when the share contradicts
      it. Trigger: the next change to the Network editor's dam fields or to
      `linked-nodes`, or a client model where a marked dam's typed share
      disagrees with its siting.
      **Done (2026-10-30, branch feat/o30b-dam-siting-hint):** `GET
      …/map/linked-nodes` returns `dams` (each linked dam outline's
      `damPosition`); the one-node form says the Siting under *Upstream
      inflow to dam* and warns, never blocks, on an off-channel dam at
      100 % or one on the river at 0 % (`fields.ts` `damSitingHint`; no
      warning in between, on outlines marked differently or unsaid, or
      without a dam). ui.md, maps.md § Start from the map, api.md.
- [x] **A DEM that routes a lower river elsewhere** (new in issue #390's
      gauge run). **Obsolete (issue #472, 2026-10-09):** the fix compared the
      placed area with the mapped reach's, and the mapped network no longer
      judges the outlet; the outline follows the DEM's rivers by decision. On 2 flat lower rivers GLO-30 has no channel within
      2.5 km carrying the river, and Delineate accepts a catchment under
      half the published area with only the *unmatched* caveat. Durable
      fix: refuse, or ask, when the placed area is under ~10 % of the
      reach's area and no matching channel lies within 2.5 km (the same
      rule finding 7 asks for), and name the cause ("the elevation model
      routes this river elsewhere here: draw or import the boundary").
      Trigger: finding 7's fix, which should cover these with a test on a DEM whose
      river is diverted.
- [x] **Pans: the non-contributing area of a delineated catchment**
      (persona-hydrologist finding 8, 2026-10-03, branch wip/r3-pans;
      design/delineation.md § Pans, design/pans-research.md): the area
      draining into pans (closed depressions at least 1 m deep, 0.1 km² in
      floor, holding at least 100 mm of their catchment's runoff) is reported
      beside every delineation (193, delineate-9), Start and Divide plan
      (per piece, per unit's whole catchment; start-11) and click piece (its
      line on the sheet and its saved description), with the effective area;
      the routed catchment is unchanged.
- [x] **Take the effective area into the model** (from finding 8's fix;
      branch wip/r5-effective-area, migration 195). Use this area (an
      accepted proposal's feature, a saved sub-catchment, a parcel), Start's
      and Divide's area ticks all ask gross (the default, as WR2012's
      quaternary areas are) or effective (less what drains into pans) for a
      piece holding pans; the feature keeps its figure
      (`map_feature.non_contributing_m2`, dropped with a new outline), the
      node records the basis (`node.area_basis`), and the revision reason
      and the decision say which ([maps.md § Pans and the effective
      area](./maps.md#pans-and-the-effective-area)). On the way, Divide
      redraws a unit's own parcel in place even when the area taken changes
      (it read the link after the model save had cleared it).
- [x] **Cross-check a pan against the river network** (from finding 8's
      fix; 2026-10-03, branch wip/r5-pan-check, delineate-12, start-14,
      migration 196; design/pans-research.md § Storage on a river). A
      depression passing every pan test that a river-network reach reaching
      the sea (HydroSHEDS' `ENDORHEIC` 0, now loaded as
      `river_reference.endorheic`) or a drawn river flows through and out of,
      where the ground falls past its floor within 500 m of the spill (a
      wall), or that a dam of the register or the map holds, is storage on a
      river: listed apart (`pans.onRiver`), not counted. Measured: around
      Bultfontein every reach counted would have flagged 68 of 179 pans (HydroRIVERS
      runs through pans, being traced on a filled DEM); the rule flags none
      there, and 2 dam-like depressions in the eastern Free State (a 61 km²
      catchment's 49 % "into pans" was a dam). WR2012's endoreic polygons sit
      behind a registration with no published licence: not used.
- [ ] **Reload the river network for its ENDORHEIC flag** (from the
      cross-check above). A network loaded before migration 196 has
      `endorheic` NULL, which the cross-check skips, so it does nothing until
      the network is loaded again (`pnpm dev:tiles:rivers` locally, the
      production reference load from a file `bin/tiles-dev.sh rivers` wrote
      after this change). Trigger: the next reference load, or before the
      first production deploy, whichever comes first.
- [ ] **Farm dams under 10 km² still pass as pans** (from the cross-check
      above). In the eastern Free State window 21 of the 28 remaining "pans"
      fall past their floor within 250 m of the spill, as below a wall
      (against 18 of 171 around Bultfontein): farm dams on streams no
      HydroRIVERS reach maps and the (synthetic, locally) register doesn't
      hold. Durable fix: load the DSO register of dams (its licence first,
      maps.md § Sources), which the cross-check already reads; failing
      that, measure a wall test without a mapped river (a steep drop past
      the floor within ~250 m) against the register's dams and OSM's
      `water=reservoir` before adopting it, since it would also catch a pan
      on a terrace edge. Trigger: the register's licence settled, or a
      client catchment outside the pan veld with a large non-contributing
      figure.

## Crop factors (issue #54 item 1)

- [x] **Reference crop library and Load crop factors** (2026-09-26). ARC/SABI
      A-pan factor tables and
      SABI 2021 system efficiencies, loaded into the crop table from the Crops
      tab with a diff and the demand difference, saved through the normal
      save bar ([model.md §2.3 item 8](./model.md), [ui.md § Load crop
      factors](./ui.md#load-crop-factors)). No project's numbers change by
      default.
- [ ] **The hydrologist's choice (Q9/Q10).** Which crop set each catchment
      uses (library, a node-based workbook's factors × Kp, their own) and which irrigation systems the
      farms have. Then record the choice and evidence in
      `docs/engine-audit.md` and load it (the dialog does the loading).
      Also for them to confirm: a Table 4.14 part month (e.g. mealies to
      15 Feb) keeps its printed factor rather than being prorated, and the
      stage-to-month rule for vegetables (model.md §2.3 item 8). Trigger:
      their answer on #46.
- [x] **b023 crop-table slips flagged on import** (2026-09-30, issue #289).
      Rows copied from another crop, a negative factor, a lone 0, a lone
      spike or dip of more than 0.3 and a factor above 1.0 each give an
      import-report warning (`crop-factors-copied`, `crop-factors-suspect`),
      both importers alike; the factors import unchanged ([model.md §2.3
      item 3](./model.md)). Load crop factors lists them under a b023
      workbook source too ([ui.md § Load crop factors](./ui.md#load-crop-factors)).
- [x] **A node-based workbook's crop sheets** (2026-09-30, issue #289).
      The reader, `spreadsheet/import/nodeCrops.ts`, reads them. It
      finds [Crop_Factors] and [Crop_Areas] by name (ignoring case, spaces
      and underscores) and their tables by header row (twelve month names in
      any order, then "Crop(s)"; "Farm …" then a column per crop). It returns
      each crop's twelve factors (Oct..Sep) and efficiency, each farm's areas
      in m² (hectare columns converted), the A-pan and effective-rainfall rows, and warnings (a missing
      sheet or header, a non-numeric or out-of-range cell, a duplicate, a
      crop in one sheet but not the other). The set is marked
      `shape: 'fao-et0'`. It runs in the import worker
      (`createWorkbookImport().readNodeCrops(file)`), parses only those two
      sheets and is tested on a synthetic workbook of that layout
      (`testWorkbook.ts` `syntheticNodeBased`). Load crop factors
      offers it as its third source, with Kp defaulting to 0.75
      (`SOURCE_KINDS`, `defaultKp` in `crops/loadFactors.ts`) and the
      reader's warnings listed ([ui.md § Load crop
      factors](./ui.md#load-crop-factors)).
- [x] **One table of irrigation efficiencies; drip the new-farm default**
      (2026-09-28, issue #90 answering #54 Q10). The engine's
      `IRRIGATION_SYSTEMS` is now the SABI 2021 Table 4 set with Q10's values
      (drip 0.90, micro 0.82, pivot 0.85, permanent sprinkler 0.80, movable
      sprinkler 0.75, surface 0.70); the crop library's `LIBRARY_SYSTEMS`
      re-exports it and the farmer view names the nearest of it. New farms
      start on drip (`NEW_FARM_IRRIGATION` e = 0.90; migration 099 sets the
      column default). Saved farms keep their values (a value off the table
      shows "Other" in the helper); no engine version change, since the run
      reads neither ([model.md § Irrigation efficiency](./model.md)). Still
      the hydrologist's: which system each farm's crops are under (the item
      above).

## Demand objects and run of river (issue #54 items 2b–2d)

- [x] **Demand objects, phase 1** (2026-09-27, engine 1.7.0, migration 088).
      Several non-crop demands per unit (category, monthly or per-unit
      sizing with losses and a profile, return share, priority against the
      crops, internal or piped out), supplied from the unit's own sources,
      reported per object ([model.md §2.7f](./model.md)); the Network node
      form's Demand objects section ([ui.md](./ui.md)); the b023 importers map
      a gross demand typed over the crop formula to one
      (scripts/wbt-import/README.md). No project's numbers change.
- [x] **A pump capacity on other water users** (2026-09-30, engine 1.58.0,
      no migration). The farm's `pumpCapacityM3Day` on a user node, no supply
      rule; a priority user's claim capped to it; the `pump_limited` series and
      summary means; the Other water users panel's
      Pump capacity with the pumps × m³/h calculator, a scenario `node.set`,
      the run comparison and the summary CSV ([model.md §2.7c](./model.md)).
      No importer sets it: neither b023 importer creates user nodes. Its
      policy choices are listed under § Hydrologist.
- [x] **A water source per demand: river abstractions beside a unit's dam**
      (2026-10-01, engine 1.65.0, migration 170, issue #344, #342 items 4
      and 5). A unit's crops and each demand object draw on the dam (the
      default, the unit's supply rule) or on a river abstraction of their
      own with its own pump and an optional pool (capacity only: it starts
      full, its area is estimated), after the dam side, from the flow passing
      the dam with its spill, by the demand objects' supply order
      ([model.md §2.7j](./model.md)). The node form's **Water for …**
      fields, a scenario `node.set` / `demandObject.set`, the run comparison,
      the series `river_take@`, `river_pool@`, `river_pool_evaporation@`,
      `FarmSummary.riverTakes` and the water balance's pool evaporation
      (both dropped in engine 1.86.0, issue #523 B2: a pool is storage only).
      Supersedes draft PR #341's pool on a dam-less run-of-river unit. No
      importer sets it (b023 has no such abstraction). The decisions are
      open question R2 in engine-audit.md, listed under § Hydrologist.
- [x] **A river abstraction's pump-limited demand** (2026-10-02, engine
      1.66.0, follow-up from PR #350). Each abstraction with a pump capacity
      publishes `river_pump_limited@<key>`: the demand its pump left unmet
      while the flow its level left, or its own pool, still had the water
      (within the allocation room), as an other water user's `pump_limited`
      does (§2.7c). `RiverTakeSummary.avgPumpLimitedM3Day` and
      `daysPumpLimited`; the Units & supply **River abstractions** table and
      the summary CSV's River abstractions block show them
      ([model.md §2.7j](./model.md)). Nothing else in the run changes.
- [x] **Run of river from the importer** (2026-09-27). `--run-of-river`
      (seed: `WBT_RUN_OF_RIVER=1` per workbook) imports the flagged dummy-dam
      and dam-less units as run of river with an uncapped pump; set per
      workbook in the private seed settings.
- [x] **Demand objects: date-window schedules** (2026-09-28, engine 1.17.0,
      migration 105, issue #90 Q4 and Q12). The client answered: the daily
      pattern depends on the demand type (a town's is fixed, irrigation's
      varies) and the switch is set by date, not by river flow. A `schedule`
      on the object: windows (every day, a yearly MM-DD span wrapping the
      year end, a one-off date range, days around Easter), narrowed to
      weekdays, each with a factor (0 = off), the later window winning;
      applied in `network/demandObjects.ts planObjects` before the split and
      recomputed by the self-checks; days off reported apart from days
      short (`DemandObjectSummary.daysOff`); the node form's On/off schedule
      ([model.md §2.7f](./model.md), [ui.md](./ui.md)). Off keeps today's
      meaning: no demand, so no supply and nothing returned.
- [ ] **Demand objects: the off reason (parked 2026-10-01).** Not built.
      The hydrology holds up, but no catchment we hold has an on/off schedule,
      so building it now would be guessing at a need (issue #54). Open
      (issue #90 Q12, parked): what causes
      off days (occupancy, works downtime, load-shedding, switching to a
      borehole), whether an off period can mean "supplied from elsewhere"
      (no river take, the return goes on) or "curtailed" (counted as a
      shortfall) rather than "not needed", and whether a treatment works
      keeps discharging while its user is off the river. Today every off day
      is "not needed" (no demand, no return). Durable fix: a `reason` on a
      schedule window (`notNeeded` / `elsewhere` / `curtailed`), carried into
      the return as a per-day override (an `elsewhere` day keeps its return,
      from a set discharge or the recent mean) and into the summary
      (curtailed days as short, elsewhere days as met elsewhere). Trigger:
      a real demand object whose off days aren't "not needed".
- [x] **Demand objects: an uploaded daily factor series: dropped
      (2026-10-01, issue #54).** The date-window schedules cover recurring
      patterns, common practice (WEAP) uses monthly profiles plus windows,
      and no record we hold needs a daily series. Reopen only if a client
      brings a record the windows can't describe.
- [x] **Demand objects: a structured demand source** (engine 1.56.0,
      2026-09-30, migration 139; issue #54 Q11, confirmed in issue #90). A
      `source` on the object (`meter` | `aadd` | `perCapita` | `other`, null =
      not recorded, the note kept for the detail); `meter` and `aadd` must be
      sized `monthly`, `perCapita` `perUnit` (modelRules `doSourceSizing`).
      Set by the node form (picking a source sets and locks the sizing), the
      scenario ops and both workbook importers (`other`, the typed-over
      demand); a record only, so a run is the same with any source. Shown in
      the run's demand-objects table (a Source column and each source's
      share of the demand) and the summary CSV ([model.md §2.7f](./model.md)).
- [x] **Demand objects: the source in the evidence report** (report format
      `evidence-9`, 2026-09-30, issue #259). § 6 of the evidence report
      lists each demand object on the applicant's units (theirs, or a unit
      the application adds) in either run: what the application does to it
      (added, changed, removed, unchanged), its sizing, its source and note
      as the model holds them, each run's mean demand and its share
      supplied, with the by-source line the run's table prints above it
      (`demandBySource` moved to the engine as `network/demandSources.ts`,
      `demandSourceShares` for the report, which says "not recorded" even
      when nothing is). Page 1 cautions when less than half of that demand is
      from meter records, and *Expect questions about* names the objects with
      no source. The PDF and the preview are the same layout. A pack drafted
      before `evidence-9` has no `demandObjects` and prints without § 6, its
      stored manifest still matching its hash ([evidence-pack.md](./evidence-pack.md#what-a-pack-holds),
      [ui.md § Evidence report](./ui.md#evidence-report)).
- [x] **Restrictions: the basic-needs floor** (2026-09-30, engine 1.44.0,
      issue #123, migration 127; agreed in issue #90 Q13). A domestic or
      municipal demand object has a floor of population × 25 l a day (its
      `population`, or a per-person object's count); a `demand.scale`
      restriction never cuts it below that, the curtailment report and the
      share-the-pain board never leave its unit less than its floor once the
      EWR is met (what the floor keeps is shown), and the results, the
      summary CSV and the demand-objects table report the days and volume
      below the floor apart from the shortfall, with the l/person/day
      supplied as the municipal level ([model.md §2.7f](./model.md)). Cuts
      stay one % for every category (#53 O4). WP-3.8's drought restriction
      rule (a cut by dam level) holds the same floor: done (engine 1.54.0,
      2026-09-30, [model.md §2.7i](./model.md)), through `planObjects`'
      floor and `dayFloor`, checked by the `droughtRestriction` self-check.
- [x] **A scenario op for demand objects** (engine 1.45.0, 2026-09-30;
      related: issue #73 "Later scenario ops"). `demandObject.add` /
      `.set` / `.remove` ([scenarios.md § Op catalogue](./scenarios.md#op-catalogue)):
      add checks every field and puts the object on a unit only; set changes
      one field (every one but `id` and `nodeId`, the schedule rebuilt from
      its windows' fields), consecutive sets on one object are one edit
      group (a sizing switched with its count and litres); the save rules
      apply after each group. Classified by the object's unit (proposal on
      an owned unit, as a borehole). Applicants: a `demandObjects` mask kind
      (opaque id and name, `applicationMask`, the results' `reIds`), and
      `node.remove` counts only objects they see. Override mode records an
      object added, changed (per field, schedule included) or removed, and
      "Add a change" has the three ops, the schedule included. Run comparison now lists a changed object note. The fuzz
      generator and the invariants cover them.
- [x] **Per-category scaling of demand** (engine 1.45.0, 2026-09-30; issue
      #123's DWS % restrictions per category). `demand.scale` takes an
      optional `part`: `crops` (a unit's crop water requirement) or a demand
      object category (`domestic`, `municipal`, …), so a what-if cuts
      domestic by 10 % and irrigation by 30 % as two ops. A part's factor
      stacks on the unit's own and goes through the same basic-needs floor
      (engine 1.44.0, `planObjects`): a domestic or municipal cut never goes
      below the floor ([scenarios.md § Demand scaling](./scenarios.md)).
- [x] **WP-3.8's drought restriction rule** (engine 1.54.0, 2026-09-30,
      [model.md §2.7i](./model.md)). `settings.droughtRestriction`: review
      and lift dates and up to six levels, each a storage threshold on the
      total farm dam storage and a % cut per part of demand (crops, each
      demand-object category), the basic-needs floor kept; off by default.
      Series `restriction_level`, `restriction_cut@<part>`,
      `restricted_demand`; `RunSummary.droughtRestriction` and its summary
      CSV block; the `droughtRestriction` self-check; Settings → Drought
      restrictions, the Units & supply tables and the outlook's "Use as the
      drought restriction rule" (the review triggers, R6); `settings.set`
      in scenarios and the run comparison's lines. No migration: the rule is
      part of `project.settings` (jsonb). Also built (engine 1.54.0, the
      same PR): the rule on some dams or each unit's own dam (`basis`,
      `damNodeIds`) and on some units (`nodeIds`), moved with a project
      copy; the EWR-failure trigger (`ewrTrigger`, the site's EWR not met
      the day before a review); a rule started from the WUA's published
      notice (`restrictionRuleFromNotice`, in Settings and the scenario
      form); and resumed runs, bit-identical to the uninterrupted one and
      self-checked. Cutting the other water users is a question for the
      hydrologist (§ Hydrologist), not built.
- [x] **The licensing gate on river pumps and the EWR** (2026-10-01, report
      format `evidence-10`, engine 1.60.0 for the run warning, issue #54,
      built on #90 Q15 and Q16's recommendations). Two checks that stop an
      evidence pack's issue, read from the runs' stored models: every river
      pump, other water user and off-take either run rests on has a
      capacity, and an application's own new or changed river abstraction
      leaves the EWR or a hands-off flow in the river in every month it
      takes. Model saves and runs stay unrestricted. A dam-less farm under
      river first or trigger now warns that its dam route bypasses the pump
      ([evidence-pack.md § What stops issue on the river](./evidence-pack.md#what-stops-issue-on-the-river)).
- [ ] **The licensing gate's choices to confirm** (`evidence-10`; to put to
      the hydrologist through #90 / #46). Built on these, each confirmable:
      the baseline's existing users are exempt from the EWR check (Q15's
      recommendation read "any project used for a licence application"); a
      hands-off flow must cover every month the works take; any change to
      the applicant's unit puts its river take under the check; the EWR
      kept counts as protection even in a model whose EWR is 0 (the
      Reserve rows then say *Not assessed*, so nothing is hidden). Trigger:
      the hydrologist's answer to Q15 and Q16. **Provisional decision 2026-10-01**
      (issue #90, to be confirmed by the client's hydrologist): Q15 and Q16
      as built, required for licensing evidence and not to save or run a
      model (NWA s18; a b023 import has no capacities).
- [ ] **A dam-less unit under river first or trigger bypasses its pump**
      (engine 1.60.0 warns, model.md §2.7e). Only run of river zeroes the
      dam split and River to dam, so on a unit with no dam the other rules
      irrigate what is routed to the absent dam straight from the river,
      past the pump capacity. The evidence check counts it as unbounded,
      and the run warns, judging "no dam" over the run's days as the check
      does (a dam not in service yet or silted empty inside the run
      included; `damPresence`). Durable fix: send K, M and O through the
      pump under those rules when there is no dam (a change to the model's
      numbers: an engine-audit.md finding, *needs hydrologist*, then
      `pnpm gen:liability`). Trigger: the hydrologist confirming how a
      dam-less river-first unit should take its routed water.
- [ ] **Pump capacities for the run-of-river units.** The importer leaves
      them uncapped (b023 has none) and every run warns; an evidence pack
      can't be issued on such a run until they are entered (`evidence-10`). Enter them in the
      Network tab's Supply section once the capacities are known.
      Trigger: the capacities being supplied.
- [ ] **Effective rain on a typed-over demand beside crops.** b023 takes
      effective rain off a farm's whole gross demand, typed part included;
      the imported object isn't reduced by rain. No effect where the farm has
      no crops. Durable fix, if a workbook
      needs it: an object option to share the unit's effective rain, or the
      hydrologist confirming a domestic demand isn't reduced by rain (the
      physical reading). Trigger: a workbook with a typed-over demand on a
      cropped farm.
- [x] **The browser importer has no run-of-river option** (2026-10-01).
      The in-app workbook import has the Python's `--run-of-river`:
      `extractProject(…, { runOfRiver: true })` (`asRunOfRiver` in
      `spreadsheet/import/farms.ts`, same units, fields and notes), behind
      the review's *River pumping units* checkbox, off by default and shown
      only when the importer flags a unit. Parity: `fixture.test.ts` against
      the committed `synthetic_b023.run-of-river.*` output, and the local
      `sourceWorkbooks.test.ts` on the client workbooks.
- [x] **A dated `demand.scale` that changes no day applied anyway** (round 4
      finding, 2026-11-24). Its months never between its dates, or its window
      outside the run, left a scenario that said demand changed while its run
      equalled its base; `series.scale` already refused the same. Done (engine
      1.119.0): refused as a problem (`overrides.ts`
      `datedDemandWindowProblem`, against an outer bound of the run window as
      the earlier ops leave the simulation period; scenarios.md § Demand
      scaling). A saved scenario holding such an op now shows it as "Doesn't
      apply", and running, submitting or freezing licence terms with it is
      refused (422) until the op is deleted; nothing stored is migrated.

## Rain forcing, fitting at import and river off-takes (issue #54)

- [x] **Areal rainfall correction** (2026-09-27, engine 1.13.0). A fixed
      factor per month on the rain GR4J runs on, with its method and source,
      recorded in the fit record's forcing ([model.md §2.4g](./model.md);
      Settings → Flow calibration). Demand and the dams keep the recorded
      rain. No project's numbers change until it is set.
- [x] **Fit at import** (2026-09-27). `pnpm import:project --settings
      <patch.json> --fit`; the seed's `WBT_SETTINGS` / `WBT_FIT=1` per
      workbook ([model.md §2.10b](./model.md)); which workbooks use it is in
      the private seed settings.
- [x] **A logger column that duplicates the gauge column** is left out by both
      importers, with a warning (scripts/wbt-import/README.md).
- [x] **A river off-take into a side branch** (2026-09-27, engine 1.14.0,
      migration 091). A transfer rule with `source: 'river'` takes from the
      flow leaving its source unit today (capacity by month, a hands-off flow,
      the EWR kept when asked, conveyance losses, sized to the destination's
      need or up to capacity), meets the destination's demand first, tops up
      its dam when asked and passes the rest on ([model.md §2.6a](./model.md)).
      The importers turn a workbook transfer into a dam-less, demand-less
      unit from a probable run-of-river unit into one; where the seed turns
      one on, its capacity is set in the private seed settings (plan.md
      question 20).
- [ ] **A seeded off-take's capacity is an assumption**
      (details in the private source repo), pending the client's answer to
      plan.md question 20. Durable fix: the client's numbers in the private
      per-workbook settings, and the sensitivity note in the private repo
      updated. Trigger: the answer to question 20.
- [x] **Canal seepage back to the river** (2026-09-30, engine 1.42.0,
      migration 126). An off-take's `lossReturnPct` (default 0, so every
      stored rule runs as before) returns that share of its conveyance losses
      to the river the same day, below the source or below the farm
      `lossReturnNodeId` downstream of it along the river (model.md §2.6a).
      The balance, the water account (`conveyanceLossM3` net of it), the
      self-checks, the EWR attribution (credited where the losses were
      charged), the run comparison, the scenario ops, the API, the model
      checks and the Transfers tab follow; the run stores
      `offtake_loss_return` on the return unit.
- [x] **Calibrating at a gauge inside the network.** Done 2026-09-30,
      engine 1.41.0: `settings.calibrationSiteNodeId` (null = the outlet,
      the default, so nothing changes for a project that never sets it).
      calibrate() scores the gauge's simulated flow (its outflow) against
      the gauge's own record, `calibrationFlowKind` and the
      independent-record test pick among the gauge's records, and the
      report, the fit record (`siteNodeId`, flagged `siteChanged` when the
      settings move) and automated calibration's plan carry the site; the
      server's rules and the uncertainty ensemble follow it. A gauge's
      record has no gauged range and no gap filling (those settings are the
      outlet records'). The API checks a new site is a gauge above the
      outlet with a record, and a copy or import moves it. Settings →
      Calibration record → *Scored at* picks it. The outlet's observed-flow
      EWR test stays the outlet's, since its requirement is the outlet's
      pragmatic EWR and a gauge's flow can't be judged against it; each gauge
      EWR site with a record gets its own test (below)
      ([model.md §2.10k](./model.md#210k-calibrating-at-a-gauge-inside-the-network-engine--1410)).
  - [x] **The run's calibration statistics at the calibration site.** Done
        2026-09-30 (engine 1.41.0): runModel scores `summary.calibration` at
        the site (`siteNodeId`, `siteName`; `fitStatus` against a fit at the
        same site), stores the gauge's record as that node's
        `observed_flow`, and the Results tab charts it as the calibration
        site's hydrograph. A stored site the run can't use warns and scores
        the outlet; Settings says so under *Scored at*.
  - [x] **EWR agreement at a gauge EWR site with its own record.** Done
        2026-09-30 (engine 1.41.0): `summary.catchment.ewrAgreementSites`,
        each gauge EWR site's record against its simulated outflow and its
        own pragmatic requirement (`ewr_cumulative`), beside the outlet's
        unchanged test, in the Runs tab and the summary CSV
        ([model.md §2.10k](./model.md#210k-calibrating-at-a-gauge-inside-the-network-engine--1410)).
- [x] **A "from MAP" helper for the areal factor in Settings** (done
      2026-10-30). The factor was typed; `arealFactorFromMap` (engine) needs
      the forcing's values, which Settings didn't load. Calibration → Flow
      calibration → Areal rainfall correction → **Work it out from a MAP**
      (`settings/ArealMapHelper.svelte`) reads the rain a run with the
      form's settings would scale (`GET …/model-input`, prepared in the
      browser), shows MAP ÷ its mean, the years and the source note, and
      fills them on Use (ui.md, model.md §2.4g).

- [x] **Rainfall station settings with no field yet** (issue #553 round 3,
      2026-10-24; narrowed by the #612 follow-up; done 2026-10-28, #612
      follow-up round 3). Every part of `settings.rainStations` now has a
      field: each land unit's station and the catchment's (the station, its
      patching priority, scaling and correcting station), each station's
      site, Rain gaps → Flagged rain the `unreliable` periods (issue #611),
      and **Catchment MAP (mm)** / **MAP source** (`catchmentMapMm` /
      `catchmentMapSource`) under The catchment's rainfall station, blank
      for the land units' area-weighted mean, with the ratio it gives
      ([ui.md § Model settings](./ui.md)). Test: `catchment-rain-map.spec.ts`.
- [x] **A settings save refused by the schema has no stable error code**
      (2026-12-26). *Done later the same day:* a `PATCH /projects/:id` whose
      `settings` the schema refuses answers `400` with the code
      `invalid_settings` (`MACHINE_ERROR_CODES`), `error` still `invalid
      request` and the zod issues in `details`
      ([api.md](./api.md)). Only English workspace pages save settings, so it
      has no farmer wording.
- [x] **A project export holding a stored-invalid rain-source period can't
      be re-imported unchanged** (2026-12-26). *Done later the same day:* a
      DB test confirmed the 400 first. The import now leaves out the periods
      a run drops, keeps the rest and names each one in the import report
      with its full content (`projects/importRainSource.ts`); a fit record's
      own list is kept word for word, with a note. The save stays strict.
      This replaces the "one-off data fix, not a looser import" proposed
      here.
- [ ] **Other stored settings a later rule refuses still block a re-import**
      (2026-12-26). Only rain-source periods are treated as a run treats
      them. Any other stored setting that a later rule refuses and a run
      ignores with a warning (e.g. `unitRain.gaugeMapMm` without its source,
      model.md §2.4h) still makes the import of that project's download a 400
      naming the field. By reading; not tested through an import, and no
      production project is known to hold one. **Trigger:** a download that
      is refused, or the next rule added to an existing setting.
- [ ] **The import doesn't say at once that something was left out**
      (2026-12-26). The note is in the Project page's Import record; the
      dialog's done step and `pnpm import:project`'s output don't mention it.
      **Durable fix:** return the server's notes in the `201` of `POST
      /projects/import` and show them in `ImportProjectDialog.svelte`'s done
      step and the CLI. **Trigger:** the next change to either.

## Notes (WP-2.7)

- [x] **Notes in the project export and copy** (2026-09-26). The export
      (`export.json`) carries the undeleted notes the exporter can read, as
      a record the importer ignores; a copy takes none. Why, per path:
      [data-model.md § Notes](./data-model.md#notes-037_notessql). Tests in
      `notes/notes.db.test.ts`.
- [x] **The notes count cache never evicted** (2026-09-26). The module-level
      map in `notes/counts.svelte.ts` kept one entry per project opened in a
      session, and a project visited again showed its first visit's counts.
      Now only the open project's counts are kept (another project replaces
      them) and sign-out clears them (`clearNoteCounts`, AccountMenu and
      FarmShell). Test: `notes/counts.test.ts`.

## Portfolio dashboard (WP-2.14)

- [x] **Fold the portfolio into the project list as a team filter** (done
      2026-09-30, issue #176). The list's rows already carried the
      portfolio's figures from the same helpers; it gained the Restriction
      (under Lowest dam) and Alerts columns, the 30-day units-short count,
      the Figures age sort (the Data heading) and `?dir=desc`, and the tiles'
      counts in its header line; with a team's chip picked it states that
      team's thresholds and who can change them. `/teams/:id/portfolio`
      redirects to `/?owner=team:<id>&sort=status`, keeping its sort. The
      team thresholds still judge the rows (`GET /projects/outcomes`). Tests:
      `portfolio.spec.ts` (rewritten for the team filter: figures, thresholds
      and a viewer, old links and Back, sorting both ways, a farmer, a team
      that isn't yours, thirty catchments at 1440 and 1280, axe),
      `projects.spec.ts`, `teams.spec.ts`, `grouping.test.ts`,
      `outcomes.test.ts`.

- [x] **The project list's data age counted to the viewer's day, not the
      project's** (WUA-manager persona, #51; done 2026-09-29, issue #137).
      `GET /projects` rows carry the project's `today` (its time zone) and
      `dataFreshness` counts to it, as the portfolio and the outcome columns
      do; the workspace header, the Data tab and the Overview count to the
      project's date too (`projects/freshness.ts` `projectToday`), so no two
      of them differ by a day. Tests: `freshness.test.ts` under skewed `TZ`,
      `projects.db.test.ts` (two zones 25 hours apart).
- [x] **Traffic-light thresholds per team (D11)** (2026-09-26).
      `055_team_settings` adds `team.settings` with a validated
      `portfolio.thresholds` (green and amber cut-offs, 0–100 %, green <
      amber; a CHECK as well as the API's zod schema, `teams/settings.ts`).
      Team admins edit them on the team page (`PATCH /teams/:id` with
      `settings`, `null` = the defaults); every member reads which apply. The
      portfolio passes them to `ewrStatus` and returns them with a `source`
      (`team` / `default`), and the page says whose they are. Each change is a
      `team_thresholds.changed` audit event on every team project. Alerts
      (WP-2.13) and the farm view don't use these thresholds (alerts have
      their own per-rule ones; the farm view shows the outlet's days not met
      without a colour), so nothing else reads them. Tests:
      `teams/settings.test.ts`, `teams/settings.db.test.ts`,
      `portfolio/status.test.ts`, `portfolio/portfolio.db.test.ts`, the
      portfolio and teams e2e specs.
- [ ] **Confirm the default traffic-light thresholds (D11).** The setting
      above makes the numbers adjustable per team; the defaults (5 % / 20 %
      of the last 30 days with the outlet EWR not met,
      `portfolio/status.ts` `EWR_THRESHOLDS`) still need the hydrologist's
      sign-off (plan.md, questions for the hydrologist, 19; issue #46). The page says
      so while a team uses them. Durable fix: the hydrologist confirms or
      replaces them; change `EWR_THRESHOLDS`, the 055 header, and the docs
      that quote them. Trigger: the hydrologist's answer.
- [x] **Bundle ceiling after the team thresholds.** Superseded: the ceiling
      has been re-measured and moved since (the guard's change log), and the
      2026-09-26 weight cut took the total to 931 KB under a 935 ceiling.
      The team page's
      thresholds panel, the portfolio's thresholds sentence and the History
      line add ~1.4 KB gzip: 925.5 KB against the 925 KB ceiling (main
      measured 924.1 KB before them), so `pnpm check:bundle` reports 926.
      The ceiling was left alone for the integrator to decide
      (`scripts/guards/check_web_bundle_budget.mjs`); weight to remove
      instead is the English-as-key catalogue in the i18n bundle item above
      (~5–7 KB). Trigger: the merge.
- [x] **Alerts column.** `alertsFiring` counts the firing `alert_event`
      rows per project in the portfolio query, and the page shows it
      (WP-2.13).
- [x] **"Farms short this week" lands at the top of the Runs tab** (fixed
      2026-09-26). The link is `?tab=runs&run=…&window=last7#res-curtailment`,
      but the Runs tab renders its results after loading, so the browser's
      own jump found nothing. RunsTab now scrolls to a `#res-*` fragment once
      the run's details have rendered (once per visit; later jumps are the
      browser's), holds it there with `holdAnchor` while the panels above
      load, and moves focus to the panel's heading (`tabindex="-1"`, no
      second scroll), so Tab carries on from there. Test: portfolio.spec.ts
      "“farms short this week” opens the Runs tab at the curtailment table"
      (the link, then a reload); it failed before the fix (landed at the
      top) and passed 30/30 at `--repeat-each=30`, 12 workers.
      Since issue #17 the panel is on Hydrological units: the link is
      `?tab=supply&run=…&window=last7#res-curtailment`, that page holds the
      fragment the same way, and the old Runs link is sent there.
- [x] **No perf guard on the portfolio query** (done 2026-09-26). The
      backend's `perf-db` vitest project (the db project's global setup) runs
      `portfolio/portfolio.db.perf.test.ts`: 10 published catchments × 60
      farms, 10-year runs, budget 500 ms, median of 7 (measured 41 ms).
      `pnpm test:backend:perf:db`, alone, not in `pnpm test` or CI
      ([testing.md § Performance budgets](./testing.md#performance-budgets)).

## Firm yield (WP-3.6)

- [x] **Contributor policies.** Done in `096_contributor_yield` (issue #73):
      a contributor queues a `yield` job as themselves on an application they
      own, for their own farm's dam or one its `node.add` ops add, and reads,
      inserts and trims only the results they computed; an assessor's yield
      on the same application stays hidden from them. The API
      (`yieldInputFor`) refuses a hidden dam with an unknown id's words, and
      the handler re-checks as the acting user through the new
      `JobHandler.alsoRole`, so the job dies once they lose the role or the
      dam. Tests: `yield/contributor.db.test.ts` (positive controls and
      fail-closed), `jobs/trust.security.db.test.ts` (the `alsoRole`
      allowlist). The Yield panel on the Applicant view followed in #73
      (`applications.spec.ts`): it offers the applicant only their own units
      and the ones their ops add, only the owner queues, and it follows the
      job on `GET …/jobs`, which now lists a contributor their own yield jobs
      (RLS, 096) where it had refused them, so the panel had never left
      "Queued" nor cancelled one (`yield/contributor.db.test.ts`).
- [x] **In-browser preview.** Done (issue #73): the preview worker
      (`lib/preview/engine.worker.ts`, WP-1.17's, a second entry of the page
      build beside the calibration worker) works out the dam's firm yield
      for the picked pattern and assurance as soon as the Yield panel opens,
      labelled "Preview · Not stored"; the job stays the stored result. Same
      input as the job (the run's own stored input, or a team scenario's
      saved ops on its base run's) and the same search, so the numbers agree
      on the same engine (unit `preview/compute.test.ts`, e2e
      `yield.spec.ts` on a run and a scenario). Viewers preview too. Not
      offered on an application (the job applies the applicant mask, built
      only on the server) and not for the curve (see below). Bundle: total
      +5 KB; the calibration worker's own file 37 → 17 KB, since the run
      code both workers use moved to a shared chunk.
- [x] **The preview across engine releases.** The browser runs the web
      build's engine and the job the backend's, released separately, so
      between a `web@` and a `backend@` release the preview can differ from
      the stored result by the engine change, and the preview didn't say
      which engine it ran. Done: the preview names its engine ("on engine
      X", `ENGINE_VERSION` from the engine's `version` module) beside the
      stored result's, and when the newest stored firm yield came from
      another engine it says so, naming both (`engineDiffersNote`, unit
      `yield/yield.test.ts`, e2e `yield.spec.ts` with the stored result's
      engine rewritten in the response).
- [ ] **No preview on an application** (a deliberate decision, pending
      #90). The Yield panel offers no preview on an applicant's scenario, on
      the Applicant view or the owner's: the job applies its ops under
      `applicationMask` (backend `scenarios/applicant.ts`), and the input
      the preview would need includes the farms the mask hides from the
      applicant (a contributor can't read the base run's input, by RLS), so
      sending it to the browser would leak them. If the client wants
      applicants to preview (their D2 answer, issue #90), the durable fix is
      a server-side preview endpoint that runs the masked search and
      returns only the yield number, never the input. Trigger: the client's
      D2 answer asks for it.
- [x] **A job started elsewhere.** The Yield panel followed only the jobs it
      queued itself, so after a reload or in another tab mid-job it showed
      the last stored result. Fixed: `GET /projects/:id/yield/jobs?nodeId=`
      (api.md § Yield) lists a dam's pending yield jobs with their target,
      read from the job payload under RLS (viewers may already SELECT a job,
      so no migration and no mirrored column; `GET /jobs` stays
      payload-free for the other kinds), and the panel picks one up on open
      and follows it to the end (e2e `yield.spec.ts`).
- [ ] **A resized dam's shape** (pending the hydrologist). **Built in engine
      1.10.0, pending the hydrologist's confirmation:** the storage–yield curve
      and a scenario's `damCapacityM3` op resize a dam along its own
      area–volume relation (A_full × ratio^b; a survey curve cut at the new
      top, or extrapolated beyond it with a power law through its top rows,
      model.md §2.13, scenarios.md § Dam capacity) instead of scaling the
      area with capacity. Drafted from the hydrologist persona's review of
      issue #46 (item 11), not the real hydrologist. Initial and minimum
      levels still keep their fractions. The `node.set` for a survey curve,
      so a scenario can carry the enlarged dam's own surveyed curve (the
      durable answer for the larger side), is built (engine 1.20.0, issue
      #67). Left: the hydrologist's confirmation of the resize (#90).
      Trigger: the hydrologist's review, or a licence application for a dam
      raise.

## Cumulative impact (WP-3.11)

Built (issue #287, migration 145): `combineScenarios` / `cumulativeImpact`
in the engine, `backend/src/assessments/` with the `assessment` job, and
the assessors' **Assess together** view
([scenarios.md § Cumulative impact](./scenarios.md#cumulative-impact-wp-311)).
Left:

- [x] **The evidence report's cumulative row reads a combined run.** C26.
      Built (report format `evidence-11`): page 1's row, now *This and the
      other applications on this baseline, together*, and § 4's combined
      table read a completed assessment of exactly this application and
      every other submitted or approved one on the baseline with their
      current ops (the combined change and the interaction at the outlet);
      without one the backend checks the combination itself
      (`checkCombination`, no model run), so a conflict makes the row *Not
      assessed* with the conflicts named, never a silent merge. Chosen over
      running the combination in the report request, which is up to 8 + 2
      model runs per GET, pack draft and issue check. A pack drafted before
      it keeps its frozen sum ([evidence-pack.md § The other applications
      together](./evidence-pack.md#the-other-applications-together)).
- [x] **The cumulative row's assessment engine** (from #71, C26; operator,
      #93). The row read the newest complete assessment of the same
      applications on any engine and printed which, so its baseline figure
      (the assessment's own run of the baseline) could differ from the
      report's. **Decided (operator, 2026-10-01): require the baseline
      run's engine. Done:** `loadCombined` reads only an assessment made on
      the baseline run's engine; one on another engine makes the row *Not
      assessed* with why (assessed on X, the baseline ran on Y: assess
      again), and while the server runs another engine than the baseline's
      it says to run the baseline again (`staleAssessment`). Tests:
      `evidence/report-combined.db.test.ts`.
- [x] **Who sees the combined row** (from #71, C26; operator, #93).
      Assessments are visible to editors only, so a viewer's report never
      shows the combined figure (viewers don't see submitted applications
      at all), and a team scenario counts as an application once it is
      submitted, as § 4 always did. **Confirmed (operator, 2026-10-01):
      both stay as built** ([evidence-pack.md § The other applications
      together](./evidence-pack.md#the-other-applications-together)).
- [x] **The reproduction bundle carries the combined row's runs.** Done
      (bundle layout `bundle-3`, 2026-10-30; the report stays `evidence-26`):
      the bundle adds the assessment § 4's combined row cites
      (`assessment/assessment.json`: its members' ops, hashes, origin and an
      applicant's own units; `assessment/report.json`: its stored report;
      `assessment/background/input.json`: its background run's input at full
      allocation), and `checkPackBundle` ties the stored report to the
      manifest's combined section (`assessment`), checks the background is
      the baseline at full allocation (`inputs:background`), and re-runs the
      combination as the job did (engine `evidence/bundleAssessment.ts`:
      each member alone under its applicant's mask, `combineScenarios`,
      `cumulativeImpact`, the dam yields, the background), each part its own
      check (`reproduce:combined`, `reproduce:dams`, `reproduce:background`),
      so `pnpm reproduce:pack` and the server's `pack_reproduce` both run
      it. The applicant projection moved to the engine
      (`scenario/applicant.ts`) so the mask is derived offline. A `bundle-1`
      or `bundle-2` bundle checks as it did, the row *not included (older
      bundle)*; an assessment gone by issue refuses the issue (`409`, draft
      again). Tests: engine `bundle.test.ts` (each tampering beside its
      control), `reproduce-pack.test.ts`, `pack-reproduce.test.ts`,
      `evidence/bundle-assessment.db.test.ts` (the job's own assessment
      re-run offline; a tampered member op and background input fail)
      ([evidence-pack.md § Reproduction](./evidence-pack.md#reproduction)).
- [x] **The server re-run's time with the combined row.** Done
      (302_pack_reproduce_parts, 2026-10-31): `pack_reproduce` checks the
      bundle without re-running and fans the re-runs out, one
      `pack_reproduce_part` job each (each run, the headline pair, § 8's
      pairs, the combined row's assessment, its background, and one
      firm-yield search per touched dam and run, up to 160 as 297 made the
      assessment's), the last one back folding them (engine
      `evidence/bundleParts.ts`: the full re-run's checks, id for id) into
      the pack's record. A stopped part fails the re-run naming it (its
      onDead, or the tick's sweep), never left hanging, and an editor runs
      it again; `pnpm reproduce:pack` is unchanged. Tests:
      `bundleParts.test.ts`, `pack-reproduce-parts.db.test.ts`,
      `pack-reproduce.test.ts`, the catalogue and the job trust sweep
      ([evidence-pack.md § Reproduction](./evidence-pack.md#reproduction)).
- [x] **Yield and reliability per dam, together.** Done (report format
      `evidence-26`, 2026-10-30): the `assessment` job works out, for each
      dam the applications touch (engine `scenario/cumulativeYield.ts`
      `touchedDams`), its firm yield (the yield job's defaults) and its
      unit's annual assurance of supply on the baseline, each alone and all
      together, as two more rows per dam (`dam_firm_yield`,
      `dam_reliability`) and `report.dams`; the Assess together matrix and
      CSV show them, and the evidence report's § 4 lists each dam under the
      combined table, a reader kept from the registered volumes reading only
      each direction when a run rested on them (`combinedDamVerdicts`). In
      the same job, not their own jobs: capped at 20 firm-yield searches an
      assessment (`floor(20 ÷ (applications + 2))` dams), about 95 s in the
      worst case on a 30-year, 16-node catchment
      ([scenarios.md § Cumulative impact](./scenarios.md#cumulative-impact-wp-311)).
      Tests: `cumulativeYield.test.ts`, `evidence/report-combined.db.test.ts`
      (touched dams get rows, the untouched one none, the yields equal the
      Yield job's, the verdicts-only reader with its positive control),
      `verdictsOnly.test.ts`, `viewerUnits.test.ts`, `cumulative.test.ts`,
      e2e `assess-together.spec.ts` and `evidence-combined.spec.ts`.
- [x] **More dams than one assessment's yield budget.** An assessment
      worked out a firm yield for at most `floor(20 ÷ (applications + 2))`
      of the dams the applications touch (the job's 300 s Lambda); the rest
      were named in its warnings, with no rows. **Built (2026-10-30,
      297_assessment_yield_jobs):** each dam × run firm-yield search is its
      own `assessment_yield` job the `assessment` job fans out to; the last
      one back (under a per-assessment lock) fills the report's
      `dam_firm_yield` cells and completes it, the report's shape unchanged.
      The cap is now `CUMULATIVE_YIELD_SEARCHES_MAX` 160 searches an
      assessment (40 dams with two applications, 16 with eight), bounded by
      the per-user assessment cap (2 in flight, counting its yield jobs)
      rather than one job's time. A yield job that dies, or ends without its
      yield, fails the assessment naming the run and dam, stored by the
      dead job's `onDead` hook, a sibling or the tick's sweep (301, for a
      lease run out or a user no longer an editor) and read so by the API
      at once; an engine change in between
      fails it too. The background at full allocation (295) still computes
      no dam yields. Tests: `assessments/yields.db.test.ts`, the job trust
      sweep, the catalogue, `cumulative.test.ts` (engine and frontend),
      `e2e/tests/assess-together.spec.ts`
      ([scenarios.md § Cumulative impact](./scenarios.md#cumulative-impact-wp-311)).
- [x] **A full-allocation baseline column** (WP-3.10). **Built
      (2026-10-30, 295_assessment_background, report format
      `evidence-26`):** the assessment takes an optional `backgroundRunId`,
      a scenario run on the same base run at full allocation with no other
      change than the mode and registered volumes (404 another project's,
      422 a run of the model, another base, another mode, other changes or
      no volume; the database guard holds project, base and mode). The job
      also runs the background, each application alone and all together on
      it, and stores that table beside the baseline's (`report.background`),
      labelled *Existing authorised use (full allocation)*: **beside the
      baseline, never as it**, since licences never drive the baseline
      (operator, issue #507). Shown as a second table on Assess together,
      in the CSV and in the evidence report's § 4; a reader kept from the
      volumes reads its EWR days and Reserve months only (D3)
      ([scenarios.md § Against existing authorised
      use](./scenarios.md#against-existing-authorised-use-a-background-at-full-allocation)).
      Tests: `assessments/background.db.test.ts`, `background.test.ts`, the
      engine's evidence report test, `cumulative.test.ts`,
      `assess-together.spec.ts`.

## Applicants (WP-3.3)

The first slice (migrations 044/045, [scenarios.md § Applications](./scenarios.md#applications-wp-33))
built the role, its RLS, applications and their workflow, sharing, the
Applicant view and the Applications tab. Left:

- [x] **The applicant's view of results** (issue #73). An applicant ran
      their application but saw no result: `/compare/runs` refuses a
      contributor (it returns `inputs`), and the scenario run answered with
      metadata only. Done in `118_applicant_results` and
      `GET …/scenarios/:sid/results`: the server reads the run and its base
      past RLS (`app_application_run_results`, for whoever reads the
      application), rebuilds the check that made the run (its `reIds`), and
      projects them (`scenarios/applicantResults.ts`, D2's default): every
      EWR site, the catchment's flows and outlet series at five or more farm
      holders, their own units and those their ops add in full, every other
      unit downstream only as "Farm 3" and a whole percentage, and what ran
      on their units, an item added under a hidden item's id shown by the id
      they gave. A run with a baseline assumption shows the EWR only (the
      share link's rule: such an op on a hidden farm makes the difference
      from the base that farm's figures), and RLS now hands a contributor
      none of that run's series (it had let them read both the catchment's
      and their own units'). The Applicant view shows it as **Your results
      against the baseline**. Tests: `scenarios/applicantResults.test.ts`,
      `scenarios/results.db.test.ts` (the string scan, who may ask, RLS,
      each with its positive control), e2e `applications.spec.ts`
      ([scenarios.md § Applications](./scenarios.md#applications-wp-33)).
      Whether an applicant may see more (the catchment below five holders,
      or results with a baseline assumption) is D2, below.
- [x] **A contributor can `SELECT` their own application runs' rows**, whose
      `inputs` snapshot holds the whole base (every farm's parameters); the
      API never returns them (RLS can't hide a column). Done in
      `046_contributor_runs.sql`: `model_run_select` lost its contributor
      branch, and what the API reads of their runs goes through `SECURITY
      DEFINER` `app_scenario_run_meta` (metadata only) and
      `app_trim_application_runs`. `run_series_select_contributor` no longer
      hands over other farms' series of their runs (only the application's
      own nodes and the catchment allowlist under the k rule). Chosen over
      storing a projection with the run, which would still leave `inputs`
      on a readable row, or drop the assessors' exact input. The results
      slice above builds its projection server-side the same way.
- [ ] **D1, D2, D3 and D14 are provisional positions** (pre-counsel
      research, 2026-10-01; [issue #90](https://github.com/jaredhoward-dev/project-water-management/issues/90);
      step-3 § 11; [legal-status.md § Positions taken pending counsel](./legal-status.md#positions-taken-pending-counsel-2026-10-01)),
      built and waiting for the client, the pilot authority and counsel
      (#92): D1 (who decides: the responsible authority, members acting for
      it, the endorsement and the conflict guard, 163_licensing_authority);
      D2 (the applicant sees the farmer scope plus the river: the k rule
      split, the issued copy's frozen units, 164_applicant_visibility and
      165_applicant_copy); D3 (names to editors, owners and the linked
      farmer; volumes outside the organisation as totals, 162; [allocations.md § Who sees what](./allocations.md#who-sees-what));
      and the outcome words (D14: `licence_issued`, `licence_refused`,
      `application_rejected`, `not_considered`, 163; the project's licence
      record uses them too since 233, plus `application_withdrawn`), whose
      labels may follow the pilot authority's house style. Trigger: the
      client's answers.
- [x] **Drop 161's licence-record words (the contract step of 233).**
      233_licence_record_outcome_words (issue #523 G9 (b)) moved
      `project.licence_outcome` to the authority's words, but
      `app_set_licence_outcome` and `PUT /projects/:id/licence-record` still
      take `granted`, `refused` and `withdrawn` (`LEGACY_OUTCOMES`,
      `backend/src/licence/routes.ts`) and store the new ones, so a backend or
      web release from before 233 keeps working while the other catches up.
      Fix: a migration that replaces `app_set_licence_outcome` without the
      mapping, and the route's enums without the legacy words (the
      licence-record DB test's "161's words" case turns into a `400`).
      Older `licence.outcome` audit events keep their words; the timeline
      reads them. Trigger: the first `backend@` and `web@` releases that both
      contain 233 are in production. **Done** by
      303_contract_licence_words_acts_for: 233 first shipped in backend@0.4.0
      and web@0.3.0 (2026-10-13); production ran backend@0.13.1 and
      web@0.10.0 when it landed. `LEGACY_OUTCOMES` is gone and the route
      answers `400` for the old words (`licence-record.db.test.ts`).
- [x] **Drop `project_member.acts_for_authority` and 163's
      `project_member_authority` trigger (the contract step of 229).**
      229_authority_delegates (issue #523 G5) moved who acts for the
      responsible authority to `authority_delegate` and redefined
      `app_acts_for_authority` to read only its confirmed rows, but left
      the old flag in place (read by nothing new; `water_app` may no longer
      set it), so a backend release from before 229 keeps working during a
      deploy. Fix: a migration that drops the column and 163's
      `project_member_authority()` trigger and function (from their latest
      definitions), and the DB tests that still write the column
      (`projects/authority.db.test.ts`, `authority-delegates.db.test.ts`)
      turn into checks that it is gone; the catalogue guards stay green.
      Trigger: the first `backend@`
      and `web@` releases that both contain 229 are in production, and
      deployment.md runbook step 18 (each authority reviews its
      grandfathered delegates) is done. **Done** by
      303_contract_licence_words_acts_for: 229 first shipped in backend@0.4.0
      and web@0.3.0 (2026-10-13), and the `authority-grandfathered` check
      found no grandfathered delegates in production that day, so step 18
      had nothing to review. `authority.db.test.ts` checks the column,
      trigger and function are gone; `authority-delegates.db.test.ts` still
      replays 229's carry-over, re-adding the column inside its rolled-back
      transaction.
- [x] **Oracles.** Closed by `049_applicant_oracles` and the engine's
      `mask` (then `maskedNames`). The project owner puts an applicant and their
      consultant in an applying party (`project_member.party`); an applicant
      shares only within it, picked from `…/share-candidates`, so every other
      id or address gets one answer. An application is checked in its
      applicant's namespace (hidden farms under their anonymous names, hidden
      crops under their ids), so a rename to a hidden name applies like a
      free one and the hidden farm is suffixed in that application's runs,
      for the assessors to see. Application names are unique per owner, not
      per project. Tests: `scenarios/oracles.db.test.ts`
      ([scenarios.md § Applications](./scenarios.md#applications-wp-33)).
- [x] **Hidden ids and counts in an application's messages.** An op that
      targeted or reused the id of a hidden crop, transfer, land-cover patch
      or borehole answered differently from a free id (`… not found` against
      applied, `… already in use`), an op on a hidden farm reported what it
      dropped (`dropped 2 crop area(s)`), and a rule could quote hidden data.
      Done in the engine's `mask` (`applyScenario`, built by `applicationMask`):
      hidden items meet the ops under opaque ids (and names) no op holds, so
      a hidden id answers exactly as a free one; afterwards they get their
      ids back, and an item an op added under a hidden id moves to a fresh
      one (`reIds`, for the assessors), so the hidden item still lines up
      with the base by id. `node.remove` counts only what the applicant sees.
      A rule an op breaks because of hidden data (a hidden item, a hidden
      farm's borehole rule, flow shares over 100 % or no catchment area left
      while any farm is hidden) reads only "doesn't apply to the catchment as
      modelled". The applicant projection now shows their own farm's
      boreholes, which it had left out. Tests: `scenario/overrides.test.ts`
      ("mask: ids, counts and value rules"), `scenarios/applicant.test.ts`,
      `scenarios/oracles.db.test.ts` ("ids and counts"), each with its
      positive control ([scenarios.md § Applications](./scenarios.md#applications-wp-33)).
- [ ] **The wording of a value rule refused because of hidden data**
      ([issue #90](https://github.com/jaredhoward-dev/project-water-management/issues/90)).
      Built on the recommended default: the applicant is told only "doesn't
      apply to the catchment as modelled" (`MASKED_RULE`), never which rule
      or the hidden values; the assessors, checking the same application,
      read the same words (the check is judged in the applicant's
      namespace). **Pending the client**: whether an applicant may be told
      more (which rule, or "the catchment would have no land left"; for
      that catchment-wide rule `MASKED_RULE_AGGREGATE` already gives the
      aggregate when the hidden units have 5 or more holders).
      The refusal itself stays: a model breaking a save rule can't run.
      Trigger: the client's answer on issue #90.
- [x] **Comments / NGO access** (WP-3.15, scenario half, issue #71): done in
      `115_scenario_share_notes`. A submitted or decided application gets
      read-only share links (the Application panel's Share dialog: an
      assessor or its applicant; `POST /share/scenario`, a redacted
      projection with the EWR per site first, results only when the stamps
      verify), and comments (the notes drawer on the Application panel and
      each Applications row) with the `assessors`, `parties` and
      `public_participation` audiences, the read/write matrix in
      [data-model.md § Notes](./data-model.md#notes-037_notessql), and every
      edit of one kept in `note_revision`. An NGO (since 166 with no role, through the link) opens the
      link, signs in from it and comments (`e2e/tests/scenario-share.spec.ts`).
- [x] **Pack targets for share links and notes** (WP-3.15, the pack half):
      done in `128_pack_share_notes` (2026-09-30, issue #71). An editor
      links an **issued** pack from its page (`targetKind: 'pack'`,
      `app_share_link_creatable` / `_visible`); `POST /share/pack`
      (`app_share_pack`, public) answers exactly what verify does plus,
      while the pack stands, a redacted projection of its own frozen report
      (the river's rows and sites, the `k` rule on volumes); a superseded or
      withdrawn pack's link says so, and why, with no figure. `note.pack_id`
      (`team` or `public_participation`, open while a pack link is live, every
      edit kept), `GET|POST …/notes?packId=`, the pack page's Notes, and a
      pack view on `/share` ([evidence-pack.md § Sharing and comments](./evidence-pack.md#sharing-and-comments)).
      Two decisions against the first sketch here: no PDF key through the
      link (the PDF carries every unit's figures and the applicant's
      statement, which the projection withholds), and no applicant-made
      link, since applicants read no pack then (since built in 131:
      "Applicants' access to their own application's packs", § Evidence
      report).
- [x] **Packs from the Applications list** (WP-3.14): built 2026-09-30
      (issue #71). The Applications tab and the Application panel list each
      application's packs and link to the pack view
      ([ui.md § Evidence pack](./ui.md#evidence-pack)).
- [x] **A comment-only role for NGOs** (WP-3.15). Done 2026-10-01
      (166_public_participation; licensing positions item 7, provisional
      position, pre-counsel research): no role at all. Anyone signed in
      comments through a live link to an application or an issued pack (a
      *link participant*, `POST /share/comment`, 10 an hour), reads only what
      the link shows, and is never made a viewer; the e2e
      (`scenario-share.spec.ts`, `pack-share.spec.ts`) comments as a
      non-member ([scenarios.md § Sharing and
      comments](./scenarios.md#sharing-and-comments-wp-315)).
- [x] **The owner's inventory of every public link.** Done 2026-09-30:
      the Project page's Share links list is every link in the project
      (`GET …/share-links?scope=all`, owner only), the baseline's and each
      application's, with what it opens, who made it, its dates and a
      Withdraw behind a confirm ([ui.md § Project](./ui.md#project), [security.md §
      Scenario links](./security.md#scenario-links-wp-315-115_scenario_share_notessql)).
      Pack links join the same list once packs are a share-link target (the
      item under § Evidence report).
- [x] **Afrikaans for the shared application page** (WP-3.15): done. The
      `share.scenario` strings are in the Afrikaans catalogue, and
      `pnpm check:i18n` reports no untranslated site, email or glossary
      string (checked 2026-09-30); the pack view's `share.pack` strings went
      through the same round in its own change. The native speaker's review
      is the Afrikaans item above
      ([#90](https://github.com/jaredhoward-dev/project-water-management/issues/90)).
- [ ] **The catchment series k (≥ 5 farm holders) for contributors** is the
      share links' rule, applied conservatively; the hydrologist and the
      client may prefer catchment flows always visible to applicants (they
      are gauge data). Pending the hydrologist and the licensing authority
      (issue #90).
- [x] **Performance of `run_series_select`.** Every viewer read of run series
      now evaluates `app_hidden_scenario_runs()` and the contributor policy's
      two helpers once per query (hashed subplans; the contributor ones exit
      after one index probe for a non-contributor). Measured ~6 ms per query
      on a loaded test database; run `pnpm test:backend:perf` alone on a quiet
      machine to confirm the budgets hold. Trigger: the next perf run.
      **Checked 2026-09-26** after 046 (one more helper in the contributor
      branch) on a quiet machine (load < 3), each suite alone:
      `test:backend:perf:db` portfolio median 114 ms (budget 500);
      `test:backend:perf`'s DB-free budgets unaffected by RLS (its GR4J
      example-run budget fails for an engine reason, tracked under Pipelines).
- [x] **Invite as an applicant with farms.** Done in
      `097_contributor_invite_farms` (issue #73): `POST /farmers` takes
      `role: 'contributor'`, so the Invite farmers dialog's **Joins as**
      *Applicant* adds a verified account, or invites any other address, as a
      contributor with the farms they hold; accepting links them
      (`app_accept_invites`, for the role the invite made them). A resend
      from the members list keeps the farms. Tests:
      `farms/invites.db.test.ts` ("inviting an applicant with farms"), e2e
      `farmer-invites.spec.ts`.
- [x] **A dominance rule beside k** (filed 2026-10-01 with the k rule's
      split, 164; provisional position, pre-counsel research, 2026-10-01).
      The use's catchment series (outflow, observed flow, EWR shortfall) and
      the volume rows show at 5 or more farm holders, but k alone doesn't
      protect a catchment where one holder does almost all the abstraction:
      natural minus outflow is then mostly that holder's use. Durable fix:
      withhold the use's series and volume rows also when one holder accounts
      for more than ~70 % of modelled consumptive use in the published run
      (one SQL helper beside the holder count, used by `app_share_series`,
      `run_series_select_contributor` and the volume projections, with tests
      at 69 and 71 %). Trigger: counsel's answer on question 5 of the
      licensing positions (k and "reasonably foreseeable method"), or the
      first pilot catchment with one dominant user.
      **Built (232_small_catchments, issue #523 G8, before a small-catchment
      pilot):** `app_run_use_shown(run)`, k and the dominance rule over the
      run's modelled supply per holder, at the registered volumes' limits
      (80 % / 90 %, `totalShown`, so one rule, not a second ~70 % one; the
      limits stay provisional under "Confirm the dominance rule's limits"
      above). Used by `app_share_series`, `run_series_select_contributor`
      (through `app_contributor_use_runs`), `app_application_run_results`,
      `app_share_run_projection`, `app_share_pack` and `app_applicant_pack`.
      Tests at the limits (80 / 80.5 %, 90 / 91 %) and on random sums
      against `totalShown`, and end to end with a positive control:
      `share/small-catchments.db.test.ts`. With it, a published DWS gauge
      record shows at any holder count ([security.md § Share
      links](./security.md#share-links)). **235 (round 6 security
      review):** the other water users' supply (`summary.users`) is among
      the parts, so a dominant mine, town or abstractor beside even farms
      withholds the use, as does one user when every farm takes nothing; k
      still counts farm holders only (decided: a user is no farmer's
      neighbour in the count).

- [ ] **Redact detached questions on account erasure** (filed 2026-10-12,
      the round 6 security review of #523; for counsel with the D3 review,
      #92). Since 234 an "Ask the assessors why" question outlives its
      draft, for the authority's s42 written reasons, and so it also
      outlives the applicant's account: the row keeps `scenario_name`,
      `problem` and `ops`, the applicant's own typed text (their node names,
      free text), which may be personal information, after the draft and the
      account are gone (`scenario.owner_user_id` is set null, 138, and the
      question no longer cascades from the scenario). The account id was
      never on the row, so security.md's retention row now says the typed
      text stays. Reads are safe: parties read only through
      `app_application_questions(scenario)`, which a NULL never matches;
      the table is editors-only. Durable fix, if counsel says erasure must
      reach it: on account deletion, redact `scenario_name` and the
      free-text and name fields in `ops` of that applicant's detached
      questions (keeping the rule kinds, the assessor text and the answer
      the s42 reasons need), in the same deletion path as 048's
      pseudonymisation, with a catalogue-style test that the account's
      deletion leaves none of their typed text; and tell the applicant in
      the Ask the assessors notice that the question stays even if they
      delete the draft. Trigger: counsel's answer on #92 (D3), or the first
      erasure request from an applicant who asked a question.

- [ ] **Portfolio e2e stalls under heavy parallel load** (seen once,
      2026-09-26, in 1 of 4 loaded batches of `help.spec.ts` +
      `portfolio.spec.ts` at `--repeat-each=40`, 12 workers, while testing
      the stylesheet wait): in the same repeat the curtailment test's table
      stayed on "Working out last 7 days…" past its 5 s check, and the
      farmer-redirect test stopped at `/farm`. Both wait on API responses,
      and the traces showed no stylesheet wait, so it reads as a backend
      stall under load (compare #41's hashing and model-save causes).
      Durable fix: trace the slow requests in a loaded run (the API's
      per-request timing log, as #41 did) and fix whichever handler stalls;
      never a longer wait. Trigger: it recurs, in CI or a local loaded run.
      Checked 2026-09-28 (issue #75): not recurred; the failing `main` runs
      that day were `runs.spec.ts` (the run-cap list test), not the portfolio
      spec. Tracked in #108.

## Landing page (issue #57, closed)

- [ ] **Performance budgets on the deployed site.** Lighthouse ≥ 95 in all
      four categories, LCP < 2.0 s on throttled 4G, CLS 0 (the issue's
      quality bar). Met locally (2026-09-28, the build served over HTTP/2
      with gzip like CloudFront; [design/landing-art.md § Quality
      bar](./design/landing-art.md#quality-bar)): 100 / 100 / 96 / 100, LCP
      1.6 s, CLS 0 on the mobile preset. The earlier 2.4–2.6 s miss was the
      measuring server's HTTP/1.1 and a background texture standing in as
      the LCP element (now vector, and landing.spec.ts checks the LCP
      element is the hero render). If the deployed site still misses 2.0 s,
      the lever left is the ~0.5 s render delay: less script before the
      landing's first paint (the root layout's app-wide code). Trigger: the
      first deploy (Phase 6), tracked on #92 (moved there when #57 closed).
- [x] **`/welcome` in Afrikaans before hydration** (issue #51, the
      international persona). The page is prerendered once, in English, and
      `app.html` says `<html lang="en">`; an Afrikaans visitor's words and
      `lang` switch together only once the app hydrates and loads the
      catalogue. `lang="en"` is correct for what is on the page before then
      (the words are English), so setting `lang="af"` early from the stored
      choice would claim Afrikaans for English text, and an inline script
      would also need its own hash in the meta CSP (`kit.csp` hash mode,
      `infra/scripts/check-csp.mjs`). Durable fix: prerender the landing
      page once per language (`/welcome` and an Afrikaans `/af/welcome`, or
      the language as a path parameter with `entries`), each with its own
      `lang`, `hreflang` links between them, and the root sending a stored
      or browser choice to the right one. Trigger: the landing page is
      linked from somewhere Afrikaans readers arrive first (a WUA's
      Afrikaans newsletter), or a screen-reader user reports it.
      **Done** (issue #137, 2026-09-30): `/welcome` and `/welcome/af` are
      prerendered from one route, `routes/welcome/[[lang=locale]]`, each in
      its language with its own `<html lang>` (`hooks.server.ts`, no inline
      script), canonical, `hreflang` alternates (`x-default` → `/welcome`)
      and `og:locale`; the switch there is a pair of links, and `/welcome`
      sends a visitor whose choice is Afrikaans on to `/welcome/af`
      (ui.md § Landing page; `landing-language.spec.ts`).
- [x] **A public summary of the engine audit** for the trust strip's first
      point: `/methods` ("How the model is checked"), linked from the trust
      strip and the footer ([ui.md § Methods page](./ui.md#methods-page)).

## Legal pages and POPIA (issues #47, #48)

The tracker is [legal-status.md](./legal-status.md) (what the drafts
assume, the questions for counsel); these are the actions, with triggers.

- [ ] **Counsel review** of `/privacy` and `/terms` and the five questions in
      legal-status.md (the CPA's reach over a free service; the Virginia
      venue clause; roles before the s21 agreement and s55 registration
      exist; email-only contact under s18; the liability wording the
      operator accepted without counsel, #47, disclaimer-review.md § 6). Trigger: before the first
      client's farmers are invited.
- [ ] **Register the information officer** on the Information Regulator's
      eServices portal ([legal/information-officer.md](./legal/information-officer.md);
      the operator files it). Trigger: before production holds client data.
- [ ] **The operator agreement signed** with each client
      ([legal/operator-agreement.md](./legal/operator-agreement.md), a
      template for counsel). Confirm the mailbox provider first: Migadu per
      the estate's DNS, but the operator's own site names Gmail (list Google
      too if mail is forwarded). Trigger: the first client going live.
- [x] **Re-acceptance when the terms change.** Built 2026-09-28 (#47): an
      account on old terms sees the re-acceptance notice before any page and
      accepts through `POST /auth/me/accept-terms`. The material-change email
      to existing account holders (Terms §16) is still sent by hand.
- [x] **Self-service account deletion** and what happens to evidence an
      account made: #90; the privacy notice discloses the current exception.
      Done: `DELETE /auth/me` and the Account page's dialog (143, issue
      #112); the open #90 parts are under § POPIA and the Step 2 release.

## Infrastructure edge

- [ ] **Move the API origin to CloudFront OAC for Lambda if direct traffic
      shows up (issue #126).** Today a direct call to the public Function
      URL is refused by the app's shared-secret check (403), but it has
      already passed the WAF by going around it and holds API concurrency
      while refused. Decision: keep the shared secret. **Trigger:** the
      `origin-secret-rejected` alarm (`infra/alarms.tf`, more than 20
      refusals in an hour, from the `origin_secret_rejected` log line in
      `backend/src/app.ts`) firing outside a secret rotation, or throttles the
      WAF's request metrics don't explain. **Durable fix:** Function URL auth
      type `AWS_IAM` behind an OAC of type `lambda`; the SPA then sends
      `x-amz-content-sha256` on every PUT/POST/PATCH, and the one-click
      unsubscribe POST (RFC 8058, sent by mail clients that can't add that
      header) moves to a signed GET. Reasoning in docs/security.md
      § Infrastructure.
- [ ] **Move the assistant's origin to CloudFront OAC for Lambda (issue
      #610, the infra review of 2026-10-27).** Its Function URL is
      `authorization_type = "NONE"` like the API's, so a direct call skips
      the WAF and takes one of the assistant's **2** reserved slots while
      the app answers 403: anyone who learns the URL id can throttle every
      chat with ~5 concurrent requests (the API's lever is 20× dearer at 40
      slots). Not switched: CloudFront OAC is documented for Function URLs
      and response streaming behind CloudFront separately, and nothing says
      OAC signs a `RESPONSE_STREAM` URL, so it needs proving first.
      **Trigger:** the `assistant-throttles` alarm firing outside a known
      burst, or before the assistant is turned on for a second client.
      **Durable fix:** for this origin only, `authorization_type = "AWS_IAM"`,
      an `aws_cloudfront_origin_access_control` of type `lambda` with
      `signing_behavior = "always"`, and `lambda:InvokeFunctionUrl` +
      `lambda:InvokeFunction` granted to the distribution (`AWS:SourceArn`);
      the panel's POST then sends `x-amz-content-sha256` (WebCrypto SHA-256
      of the body, `lib/components/assistant/stream.ts`); keep the shared
      secret as a second layer. Prove it with one streamed request after a
      staging apply before switching. (No messages POST is one-click from a
      mail client, so the API's unsubscribe reason doesn't apply here.)
- [ ] **Check the 404s on the live site after the first apply (issue #126).**
      `curl -sI https://<domain>/missing.pdf` should answer `404` with
      `content-type: text/html` (spa_rewrite's page, not S3 XML), and
      `curl -sI https://<domain>/_app/missing.js` `404` (S3 NoSuchKey via the
      frontend bucket's ListBucket grant, not `403` AccessDenied);
      `curl -s 'https://<domain>/?list-type=2'` must return the app's
      `index.html`, never a bucket listing. The map tiles (once uploaded):
      `curl -sI https://<domain>/tiles/south-africa.pmtiles` answers `416`
      from `tiles_range` (no whole-file read), with
      `-H 'Range: bytes=0-16383'` `206`, and `/tiles/x.txt` `404`. Plan-only tests
      (`infra/tests/edge.tftest.hcl`,
      `infra/scripts/cloudfront-functions.test.mjs`) can't see CloudFront's
      real behaviour.
- [x] **Record which file a reference load came from (round 4 infra audit,
      data finding 4).** A load checks the uploaded file's SHA-256, then
      drops it: the dataset rows don't say which key and hash they came
      from, so once the Actions log expires nobody can tell which file is
      live or which version to restore (the reference bucket is versioned
      for a year, deployment.md § Reference datasets, Undoing a load).
      **Durable fix:** a migration adding a `reference_load (kind, dataset,
      source_key, source_sha256)` table (rivers have no dataset table of
      their own), written in the same transaction as the dataset by
      `geo/referenceLoad.ts` and cleared by any other replace, and shown on
      `/data-sources`. **Trigger:** the
      first production load, or the next migration touching those tables.
      **Done 2026-10-03** (migration 192): `reference_load`, written by
      the replace functions in the dataset's transaction when a production
      load names its file (`geo/referenceOrigin.ts`) and deleted by any
      other replace; the load returns the file it replaced and
      load-reference.yml prints both (deployment.md § Reference datasets,
      Which file is loaded). Not on `/data-sources`: that page is the
      public, static credits page (no API call), and no signed-in page lists
      the loaded datasets with their metadata, so the record is the
      operator's (the load log, or SQL as the owner).
- [x] **A WAF rate rule scoped to the elevation-model routes (access audit,
      PR #368; operator decision 2026-10-11, issue #90: build in a later
      round).** Delineation, Start from the map, Divide and the elevation and
      water GETs read DEM or raster tiles on every call, so they cost more per
      request than the rest of the API; today they share the API-wide WAF rate
      limit. **Durable fix:** a WAF rate-based rule matching those paths with
      a lower limit than the API's, in `infra/` (plan test in
      `infra/tests/`). **Trigger:** the next infra round, or the elevation
      routes showing in the WAF's request metrics or the API's cost.
      **Done 2026-11-01:** `RateLimitDemPerIP` (`infra/waf.tf`, priority 2,
      after the auth rules), `waf_dem_rate_limit_per_ip` default 300 per 5
      minutes (100 to `waf_rate_limit_per_ip`), a regex on the collection
      paths `/api/projects/<id>/map/` delineation, start, divide,
      subcatchments(/save), channels, dem-grid, dam-trace (not the polls or
      the accept/apply/discard decisions). 300 from the UI's own pattern: one
      person mapping hard is ~200 in a busy 5 minutes (docs/security.md).
      Plan tests `waf_dem_rule` and the two `rejects_dem_rate_limit_*` runs.
- [x] **An idle-in-transaction timeout on RDS (access audit, PR #368;
      operator decision 2026-10-11, issue #90: build in a later round).** A
      connection left idle inside an open transaction holds its locks and a
      pool slot until it is closed. **Durable fix:** set
      `idle_in_transaction_session_timeout` in the RDS parameter group
      (minutes, above the longest legitimate transaction: the 60-farm runs and
      the reference loads), and check `withUser` surfaces the resulting
      error as an ordinary 500. **Trigger:** the next infra round, or any
      `idle in transaction` session seen in `pg_stat_activity` in
      production.
      **Done 2026-11-01:** 20 minutes in the parameter group
      (`infra/rds.tf`, dynamic, no reboot), computed as 5 minutes past the
      longest database Lambda's timeout (the migrate Lambda's 900 s), since
      only the gap between statements counts and a Lambda's transaction ends
      with its invocation. Cluster-wide, not per role, so the schema owner's
      sessions are covered and local dev keeps it off. `withUser` did *not*
      surface it as a 500: the killed checked-out client's `error` event had
      no listener and would have ended the Node process. `db/tx.ts` now
      listens and releases the dead client (`db/tx.db.test.ts`).
- [ ] **Swap the private VPC's S3 interface endpoint for a gateway endpoint
      (issue #967, first box): the owner's decision, not built.** The
      issue's premise was wrong: the free gateway endpoint
      (`…-egress-s3`, `infra/modules/fixed-egress/main.tf`) is in the
      fixed-egress VPC, on that VPC's private route table only, and carries
      no policy. The private VPC has no S3 gateway endpoint in either tier
      (`infra/packs.tf` says so beside `aws_vpc_endpoint.s3`), so the
      interface endpoint is the API, worker and migrate Lambdas' only S3
      path, and its policy (`s3_endpoint`, ten statements, each naming a
      role, an action and a bucket path) is the control. Nothing pins the
      endpoint's own DNS name: the backend uses the SDK's default regional
      name (`reports/storage.ts` sets an endpoint only with `STORAGE=local`)
      and no bucket policy names a `SourceVpce`; the Lambdas do depend on
      the endpoint's private DNS, which a gateway endpoint doesn't need.
      A swap can keep the policy word for word (gateway endpoints take the
      same document, and all five buckets are in the stack's region), and
      saves the hourly charge (about $9.56 a month an AZ) and the $0.01/GB.
      What it changes, and why it waits for a yes:
      (1) the three Lambda groups' egress to `vpce_s3` becomes 443 to S3's
      managed prefix list, the first rule in the root module that isn't
      group to group, which `tests/guardrails_network.tftest.hcl` (run
      "network") refuses by design; (2) the private route table stops being
      route-less (the endpoint adds the prefix-list route); (3) with
      `stripe_egress_enabled` the API runs in the stripe-egress module's
      subnets, whose route table sends 0.0.0.0/0 to the NAT and whose extra
      group already allows 443 anywhere: today private DNS keeps the API's
      S3 calls on the endpoint, but after a swap they follow routes, so the
      gateway endpoint must also be on that module's route table or the
      API's S3 calls leave through the NAT, working, and past the endpoint
      policy with nothing failing to say so; (4) the apply replaces the
      endpoint (interface destroyed, gateway created), a short window in
      which pack issue, pack PDF checks, DEM and mirror reads fail.
      **Durable fix if approved:** one PR that replaces the endpoint in
      place with the same policy document, associates it with the private
      route table and (when on) the stripe-egress API route table, swaps
      the three egress rules for prefix-list ones, drops `vpce_s3` and
      `s3_endpoint_az_count`, and changes the network guardrail to allow
      exactly `aws_vpc_endpoint.s3.prefix_list_id` on those three rules,
      with a plan test for the stripe-egress association. **Recommendation:**
      keep the interface endpoint unless the $9.56 matters more than the
      group-to-group rule; SES, SQS and Secrets Manager stay either way
      (no gateway type exists for them). **Trigger:** the owner's yes on
      #967, or a cost review of the VPC endpoint line.
- [x] **A table dataset's `reference_load` row names its originals folder
      but not its files or their hashes.** *Done 2026-12-26 as proposed
      below (`bin/upload-originals.sh`, the `originals_manifest` and
      `originals_manifest_sha256` inputs; § The rain data copy, R3-D, has
      the summary); the next three entries are what it left.* `load-reference.yml`'s
      `originals` input is recorded as `[{"prefix": …}]` and never read:
      the migrate role reads `reference/*` only (`infra/map_data.tf`
      `migrate_reference`, held there by `guardrails_map.tftest.hcl`), so
      the row can't show which upstream files a dataset was built from, or
      that the folder wasn't empty. Tile archives already record
      `{key, sha256, bytes}` per original from the provenance file
      `tiles-upload.ts` writes. **Durable fix:** do the same for tables
      with no new permission: the upload script hashes each original and
      writes a manifest to `reference/<kind>/`, and the load reads it
      under two new optional inputs (its key and SHA-256, approved with
      the run) and stores the list in `reference_load.originals`. No
      Terraform, guardrail or migration change; S3's own checksums were
      ruled out because `GetObjectAttributes` needs `s3:GetObject` too
      and a multipart SHA-256 is a composite, not the file's.
      **Trigger:** the owner's yes to the proposal in the pull request
      that added this entry, or the next refresh of a table dataset,
      whichever comes first.
- [x] **The migrate Lambda's log line doesn't name the originals manifest,
      and the files reach the load through a module-level map**
      (2026-12-26). *Done later the same day:* `loadReference` calls
      `readTableOriginals` itself and passes what it checked to
      `loadReferenceText`; the `VERIFIED_ORIGINALS` WeakMap is gone;
      `loadLogLines` (`backend/src/lambda-migrate.ts`) writes the count, the
      manifest's key and its SHA-256.
- [ ] **`bin/upload-originals.sh` has not met real S3 since its uploads
      became conditional puts** (2026-12-26). Uploads are now `aws s3api
      put-object --if-none-match '*'`, which closes the gap between the
      check and the upload; the 412 branch (`PreconditionFailed` for
      `PutObject`, CLI exit 254) is tested against a fake `aws` only, with
      the error text taken from the AWS CLI 2.36.4 help and S3's documented
      behaviour. **Durable fix:** at the next refresh of a table dataset,
      the operator runs the script twice for the same version (the second
      run must print `already up` for every file and `already up, unchanged`
      for the manifest), and records here that it did. **Trigger:** the next
      table dataset refresh.
- [ ] **An original over 5 GiB can no longer go up with
      `bin/upload-originals.sh`** (2026-12-26). One PutObject takes at most
      5 GiB, and the conditional write is a single PutObject; the script
      refuses a larger file before uploading anything (it used `aws s3 cp`,
      multipart, before). No original kept today is known to be that large.
      **Durable fix:** if one arrives, add a multipart path with the
      condition on `CompleteMultipartUpload` (`aws s3 cp --no-overwrite` in
      AWS CLI 2.36 looks like it, but its exit status on an existing key is
      not documented in its help, so it needs a trial against a scratch key
      first), or split the file. **Trigger:** the first original over 5 GiB.
- [ ] **The datasets loaded before 2026-12-26 have no originals manifest.**
      By the proposal (section 5, item 4) each gets one at its next
      refresh; nothing is re-recorded now. Operator step at each refresh:
      `bin/upload-originals.sh <kind> <version> <file>...`, then the three
      inputs it prints. The WRC Atlas zip under `originals/atlas/` serves
      two kinds and sits outside both kinds' folders, so neither load can
      list it: keep a copy under `originals/map-grid/<version>/` and
      `originals/evaporation/<version>/` when those are next refreshed, or
      leave them with `upstream_version` only.
- [ ] **The originals manifest's DB test has not run locally**
      (2026-12-26; `referenceLoad.db.test.ts`, "a load with an approved
      originals manifest records its files…"): it was written without a
      database to run it against, so CI's `test:backend:db` is its first
      run. Read that run before relying on the load.
- [x] **The assistant's fixed cost is stated three ways** (2026-12-26).
      deployment-tiers.md said ≈ $10.90, infra/README.md § Cost ≈ $10.80 and
      `budget_monthly_usd`'s description "~$10", with 125 against ~120 for
      the budget to set with it. *Done later the same day:* one figure, ≈
      $11.36 in af-south-1 (9.56 for the endpoint + 0.80 for two secrets +
      1.00 for the 10 alarms counted in `infra/*.tf`), worked out in
      deployment-tiers.md § The assistant, and one suggested budget, 125;
      `scripts/guards/tier_totals.mjs` holds infra/README.md, the variable's
      description and the tfvars example to both. Its custom metrics
      were priced later (below). The owner's side of it (the budget in
      production) is under § Blocking releases.
- [x] **infra/README.md § Cost's us-east-1 table is not summed by the
      guard** (2026-12-26). Its rows held ranges and prose, so nothing added
      them. *Done later the same day:* the ranges are single amounts, and
      `tier_totals.mjs` adds the rows, checks them against the Total and each
      group of rows (`README_GROUPS`) against the deployment-tiers.md line
      it splits. The alarm counts (50 with the renderer, 47 until it exists,
      + 10 with the assistant) are held to the Terraform.
- [x] **Reprice the tiers' CloudWatch line** (2026-12-26). *Done later the
      same day*, as three lines: 50 alarms × $0.10 = 5.00 and 12 custom
      metrics × $0.30 = 3.60, both checked by the guard, and logs ~0.07 /
      ~0.05. Totals, af-south-1 / us-east-1: minimal $78 / $64 → $82 / $69,
      full $167 / $134 → $171 / $138; with the assistant $90 / $73 → $94 /
      $78 and $188 / $151 → $192 / $155.
- [x] **Custom metrics from log metric filters have no rate** (2026-12-26).
      *Done later the same day:* deployment-tiers.md § Custom metrics and
      logs. The stack has 18 `aws_cloudwatch_log_metric_filter` resources,
      not the 54 this entry said (that counted every reference to the type),
      and a metric bills only for the hours it receives data in.
- [x] **`alarm_tier`'s description and the tiers page disagree on what an
      alarm costs in af-south-1** (2026-12-26). *Done later the same day:*
      $0.10 in both regions (Price List API, publication 2026-12-17); the
      description says so.
- [ ] **The CloudWatch Logs volume, 0.1 GB a month, is an assumption**
      (2026-12-26; deployment-tiers.md says so). Ten times as much would
      still be under a dollar. **Durable fix:** read the account's
      `IncomingBytes` once and state it. **Trigger:** the next price review.
- [x] **eu-west-1's "≈ $67/month" has no line items** (2026-12-26;
      deployment.md § Region). Nothing listed what it was made of (written
      2026-10-04 in #427, when the other two columns were $77 and $63), so
      it could not be recomputed. *Done later the same day:* the figure is
      removed; the next entry is what that leaves.
- [ ] **eu-west-1 is not priced** (2026-12-26). deployment.md § Region no
      longer states a monthly cost for it. **Trigger:** if eu-west-1 is ever
      a real option, add it as a third column to deployment-tiers.md's rate
      table and cost tables, so the guard sums it like the others.
- [x] **RDS `db.t4g.micro` in us-east-1: the rate table says $11.68, the
      line items 11.70** (2026-12-26; deployment-tiers.md and
      infra/README.md). 730 h × $0.016 = $11.68; the two cents moved no
      total. *Done later the same day:* the line items say 11.68, and
      `scripts/guards/tier_totals.mjs` now computes every quantity × rate
      line from the rate table.
- [ ] **`tier_totals`: an `ALARM_TERMS` entry no alarm uses any more is not
      reported** (2026-12-26, `scripts/guards/tier_totals.mjs`). The list
      can only grow stale on the safe side (an unused entry counts nothing),
      but it would read better if the real-tree test failed on one.
      **Trigger:** the next switch removed from `infra/`.
- [ ] **`tier_totals`' stale scan accepts any current total anywhere**
      (2026-12-26). The old "≈ $78" is now us-east-1's total with the
      assistant, so a leftover one meant for af-south-1 would pass
      (`staleTotals` compares with every total, whatever the region); checked
      by hand this time. **Trigger:** the next change of a total.
- [ ] **`tier_totals`: `defaultOf` reads one-line expressions**
      (2026-12-26). A variable whose `default` spans lines, or a local
      written over several lines, cannot be worked out; an alarm term that
      reaches one fails as "cannot work out" (never a silent zero). None
      does today.

## Housekeeping

- [x] **Three routes with no client call (round 4 reports; operator
      decision 2026-10-11, issue #90).** `POST /projects/:id/jobs`, and the
      farm `series` and `history` routes looked to have no caller in `frontend/src` (round 4 reports).
      **Durable fix:** for each, find a caller (a script, e2e, a planned
      screen) and say so where the route is defined, or remove it with its
      tests, its line in docs/api.md and its row in the route-auth inventory
      (`src/routes.test.ts`). **Trigger:** the next backend round; don't
      leave them undecided past it.
      - [x] Done (2026-11-25): farm `series` removed. No caller in
            `frontend/src`, `e2e/`, `scripts/` or `backend/scripts`; the
            only external surface is `/ingest/v1` (planned-work.md § Public
            API docs); the farm page charts its 12 months from the projection.
      - [x] Done (2026-11-25): farm `history` removed. No caller anywhere,
            and design/farmer-view.md §12 chose "compared with last season"
            from `lastSeason`, not `/history`.
      - [x] Done (2026-11-25): `POST /projects/:id/jobs` removed. No caller
            outside backend DB tests, which now queue through `enqueueJob`;
            not an integrator route. The `rerun` handler still runs a
            `manual` job queued before the removal.
- [ ] **A client navigation to a glossary topic once never committed
      (2026-10-30, seen once).** help.spec.ts › "a guide shows its diagrams
      and links into the glossary" failed once at load average ~70 (other
      sessions' suites): the click on "Fit record" fetched the topic's node
      (`nodes/21`) and its stylesheet (both 200 in 1 ms, the `<link>`
      inserted by Vite's helper), but the URL never changed in 5 s and the
      page logged no error. SvelteKit pushes the URL before it runs
      `onNavigate`, so the stall was inside `load_route` (or the navigation
      was superseded), not in the root layout's removed `stylesheetsReady`
      wait, which only ever ran after `load_route`. Not reproduced since:
      that test 30/30 at 8 workers and the whole help.spec.ts 150/150 at 12.
      **Investigated 2026-10-30 (branch `fix/o30b-help-nav-stall`): no
      cause found, not reproduced; still open.** What the trace shows:
      the fetches (`nodes/21`, `Xn3yN3Y.css`) start 3.5 ms after the click's
      `performing click action`, so they come from SvelteKit's `mousedown`
      "tap" preload (`setup_preload`), and the CSS finished (200, 0.3 ms
      receive); the previous action was the "On this page" hash click.
      SvelteKit pushes the URL only after `load_route` resolves
      (`navigate`, `history.pushState`), so the stall was in `load_route`
      (the tap preload's promise, which the click reuses via `load_cache`),
      before the click handler reached `navigate`, or the click was never
      delivered to the link. Ruled out by reading and by test:
      - Vite 8.3.4's `preloadOnce`/`preload` (node_modules/vite/dist/node/
        chunks/node.js): the `load`/`error` listeners are attached in the
        same task as `appendChild`, so a load cannot fire before them; a
        stylesheet already in the DOM returns `undefined` (no wait); JS
        deps never wait; `seen[href]` is cleared on settle either way. No
        path leaves the promise pending unless the browser never fires
        `load`/`error`.
      - A stylesheet that never answers does hold a navigation for good
        (verified with `page.route('**/*.css', () => {})`: URL unchanged,
        no error, one CSS request: the same signature), but the failure's
        CSS answered, so that is a hazard (Vite has no cap), not this cause.
      - Timing races, swept deterministically with `page.route` delays and
        manual `mouse.down/up`: stylesheet, chunk and both delayed 0 to
        200 ms (20 steps), with and without a 25 ms hover first (so the
        hover and tap preloads both run), and after the real hash click
        (waited for, and not): 200 of 200 navigated.
      - Load: the exact test flow instrumented (event log of pointer and
        click events, `pushState`, each stylesheet's `load`), CDP CPU
        throttle 4x and 20x, 70 `yes` hogs (load average 88), 10 workers:
        100 of 100 navigated, every run `css-load` then `pushState`.
      - SvelteKit supersession: `navigation_token` changes only in
        `navigate`, `popstate` and the shallow `pushState`; nothing on a
        help page does any of them mid-click. The leave guard has nothing
        unsaved there; the preload's error paths reject and are retried by
        the click's own `load_route`.
      Not ruled out: the click not reaching the link (a layout shift
      between `mousedown` and `mouseup` makes the click land on a common
      ancestor, which still leaves the tap preload's fetches and no error;
      the hash click's `holdAnchor` is released only on `pointerdown`), or a
      browser that never fired `load` for the link. Neither shows in the
      trace (it records no page events). **Durable fix:** unchanged, wait
      for a second sighting. **Trigger:** a second sighting of an e2e
      click-navigation that never commits; capture it with the event log
      above (pointer and click targets with `scrollY`, `pushState`, each
      `<link>`'s load/error) and the trace: that tells a missed click from a
      pending stylesheet or `load_route`. If it is the stylesheet, file the
      missing cap on vitejs/vite (a timeout or a `link.sheet` check in
      `preloadOnce`) and guard on our side with a real signal.
- [x] **Update Vite to 8.3.4 or later (issue #90, 2026-10-11).** Vite 8.3.4
      (#23662, fixing vitejs/vite#23652) makes every caller of the preload
      helper wait for an in-flight stylesheet, which fixes the
      CSS-before-render race in docs/upstream/sveltekit-css-before-render.md
      at its source, so that report was not filed. **Trigger:** 2026-10-15,
      when 8.3.4 passes `minimumReleaseAge` (or the Dependabot PR that
      brings it). Then decide whether the root layout's `onNavigate(() =>
      stylesheetsReady())` workaround stays (it is cheap and also guards a
      slow link) or goes, and update the upstream doc either way.
      **Done (2026-10-30): the workaround went.** `frontend/package.json`
      pins `vite` 8.3.4, and the installed preload helper (`preloadOnce` in
      `vite/dist/node/chunks/node.js`) hands every later caller the
      in-flight stylesheet promise. SvelteKit finishes `load_route` before it
      runs `onNavigate`, so the route's CSS has already arrived by then and
      the workaround added nothing, slow links included (Vite waits however
      long the CSS takes; the 10 s cap never applied there). Evidence, every
      `.css` response held 1.5 s and the glossary entry's
      `scroll-margin-top` read as it entered the DOM: styled 5/5 with and
      without the workaround (render ~1.56 s after the click); the helper
      patched back to its pre-8.3.4 memo, unstyled 5/5 (~45 ms).
      `help.spec.ts` green both ways. Removed `lib/nav/stylesheets.ts`, its
      test and the layout's `onNavigate`; help.spec.ts's "a client
      navigation waits for a slow stylesheet before showing the page" pins
      the behaviour (fails 5/5 against the pre-8.3.4 helper).
      [upstream/sveltekit-css-before-render.md](./upstream/sveltekit-css-before-render.md)
      records it.
- [x] **Playwright 1.64 (Dependabot #529, left out of #537, 2026-10-12).**
      #529 moved only the renderer image (`backend/renderer.Dockerfile`, both
      FROM lines) to `v1.64.0-noble`. With the npm packages still on 1.63 the
      pins disagree (`pnpm check:pins`), and the image lacks the Chromium build
      playwright-core 1.63 drives (`pnpm check:renderer-image`). The npm
      packages couldn't move with it, because Playwright 1.64.0 was published
      2026-10-07 and `minimumReleaseAge` refuses it until 2026-10-14.
      **Durable fix:** move all six pins in one PR, as the Dockerfile's header
      says:
      - the image tag and digest on both FROM lines;
      - `playwright-core` in `backend/package.json` and
        `backend/renderer-deps/package.json`, then `npm install
        --package-lock-only` in `renderer-deps/`;
      - `@playwright/test` in `e2e/package.json`, then `pnpm install`;
      - `pnpm gen:renderer-apt` for the apt snapshot and versions;
      - then `pnpm check:pins` and `pnpm check:renderer-image`.

      **Trigger:** on or after 2026-10-14, when 1.64.0 passes
      `minimumReleaseAge`, or when Dependabot next opens the image PR.
      **Done (2026-10-23, #570, from Dependabot #542 and #544):** all six pins
      on 1.64.1, the image at its current digest, the apt snapshot moved with
      `pnpm gen:renderer-apt`; `check:pins` and `check:renderer-image` pass.
- [x] **SvelteKit 3 and adapter-static 4 (Dependabot #533, #535, left out of
      #537, 2026-10-12).** Kit 3 no longer reads `svelte.config.js`, so
      `svelte-kit sync` fails (#533's red). adapter-static 4 needs kit 3. The
      [migration guide](https://svelte.dev/docs/kit/migrating-to-sveltekit-3)
      touches most of the frontend:
      - `$lib` becomes a `#lib` subpath import in package.json `imports`, with
        full file extensions (~2 750 imports in ~800 files).
      - `$app/paths`' `base` is removed, in favour of `asset()` and `resolve()`,
        whose pathnames don't start with `/` (108 files).
      - `goto` options are renamed: `replaceState` becomes `replace`, and
        `keepFocus`/`noScroll` become `reset: false` (~30 files). `goto` also
        rejects a URL that doesn't resolve to a route.
      - The config moves into `sveltekit({...})` in `vite.config.ts`, and
        `prerender.origin` becomes `paths.origin`. The importers of
        `svelte.config.js` follow it: `tsSyntax.test.ts`, `cssHash.test.ts`,
        `wafCaptcha` and `infra/scripts/check-csp.mjs`.
      - `data-sveltekit-*="off"` becomes `false`.
      - `version.pollInterval` now defaults to polling `version.json` hourly.
        Decide whether the static site wants that.
      - Clicking a link to the current page now calls `refreshAll()`.

      The `cookie@<0.7.0` override in `pnpm-workspace.yaml` can go then,
      because kit 3 depends on cookie 2.
      **Durable fix:** run `npx sv migrate sveltekit-3`, review what it leaves,
      and land it as its own PR with the full e2e run. Keep the static SPA with
      its fallback, `ssr = false`, the prerendered `/welcome` pages and the
      meta CSP behaving as they do now.
      **Trigger:** when someone takes it. There is no deadline, since kit 2 is
      still supported. Until then Dependabot keeps reopening #533 and #535.
      **Done (2026-10-23, #570, from Dependabot #547):** kit 3.0.1 and
      adapter-static 4.0.0. `sv migrate sveltekit-3` reprints every `.svelte`
      script it touches and lost TypeScript types and comments doing it (a
      component's props type, an `i18n-section` marker moved to the end), so
      it was used only to read its mappings; the change is text-level
      codemods and hand edits: `#lib/….js` imports, `$app/env(/public)` with
      `src/env.ts`, `resolve()`/`asset()` for links and `basePath()`
      (`lib/nav/base.ts`) where code needs the prefix, `goto`'s
      `replace`/`reset`, shallow `goto` for `replaceState` (the leave guard
      skips it), `ReadonlyURL` for helpers handed `page.url`, `src/params.ts`,
      the config in `vite.config.ts` with `svelte-options.js`, and
      `version.pollInterval: 0` (kit 2 never polled; it still checks on tab
      focus). The cookie override is gone.
- [ ] **Two sources no one could check (from #259; moved from issue #90,
      2026-10-11).** WR2012's own lake factors (the WR2012 resource centre
      needs a login; used by #256) and Linsley, Kohler & Paulhus (1982)
      "0.7–0.8 × Class-A pan" (not readable online; cited in #256,
      docs/engine-audit.md, `packages/engine/src/project.ts` and the help
      articles). **Trigger:** access to either original. Then check the
      cited values against it and correct the citation or the value.
- [x] **`devEnv.test.ts` reads the developer's real `.env.development.local`**
      (found 2026-10-01, issue #326 round 3). "loads the committed env file and
      points both URLs at the checkout database" fails on any machine whose
      `backend/.env.development.local` sets `DATABASE_URL` to another database
      (an override to run a preview database), since `loadDevEnv` reads that
      file and it wins. The code is right; the test isn't isolated. Durable fix:
      give `loadDevEnv` the directory to read (or the file list) and point the
      test at a temp directory holding only a copy of the committed file.
      Trigger: the next change to `config/devEnv.ts`, or a second report of
      the failure. **Done 2026-10-03:** `loadDevEnv(env, dir)` reads the two
      files from `dir` (default the working directory, as before), and the
      test points it at a temp directory holding a copy of the committed
      file, plus a case for a `.env.development.local` that wins.

- [x] **Run the full suites once GitHub Actions is back** (it has been off
      since 2026-09-24, billing). Work since then was verified with targeted
      tests only; the email-first sign-up (2026-09-27) changed the shared
      test helpers every DB and e2e test uses (`backend/src/__tests__/helpers.ts`
      `signUp`, `e2e/support/api.ts` `register`). Trigger: Actions
      re-enabled, or before the first release: run `test:backend:db` and
      the 14 e2e shards (or both suites locally, not beside each other).
      **Done:** Actions came back 2026-09-28, and `.github/workflows/ci.yml`
      runs `test:backend:db` and the 14 e2e shards on every push to `main`
      and every PR; checked 2026-10-30, the latest `main` run (b0265f76e)
      passed all of them.

- [ ] **Make the deploy role's sops-key grant opt-in upstream** (issue #126
      § IAM). The templates `project-baseline` module's key policy lets the
      GitHub deploy role `kms:Decrypt` the project's sops key, which no
      workflow here uses, and which would let an approved deploy run decrypt
      every production secret. The proposal (a `deploy_role_sops_access`
      variable, off here, default flipped once consumers opt in) is in
      [upstream/templates-baseline-sops-deploy-grant.md](./upstream/templates-baseline-sops-deploy-grant.md).
      The change belongs in the `templates` repo, not here. Trigger: before
      the first `terraform apply`, or the next baseline change, whichever
      comes first; then re-run the baseline stage and check the key policy.

- [x] `SECURITY DEFINER` grants (issue #37, 028_definer_grants): the catalogue
  guard now fails any `SECURITY DEFINER` function executable by a role other
  than the owner and `water_app`. The in-flight `025_share_links.sql` branch
  may add such functions; when it merges, run `pnpm test:backend:db` and make
  sure its functions revoke `PUBLIC` (the owner's default privileges already
  close them if 028 has applied first, but a database migrated in file order
  applies 025 before 028's default-privilege change, so 025 needs its own
  `REVOKE`). **Done:** 025 merged, and 028's step 1 walks `pg_proc` and revokes
  `PUBLIC` from every `SECURITY DEFINER` function already there, so 025's
  `app_share_view` / `app_share_series` are closed whichever order they ran
  in (028's header names them); the catalogue guard passes on `main`'s CI
  (checked 2026-10-30).

- [x] **Split the help content chunk** (done 2026-09-26). `lib/help/
      content.ts` (every entry, one module) was the largest page chunk at
      42.2 KB gzip, at the 43 KB ceiling. Built differently from the plan
      here (one module per category behind an id → category index): measured
      first, that split costs ~9 KB of total (11 chunks compress worse, plus
      a 2.3 KB index) while a tip still fetches ~7–11 KB. Landed instead: the
      text is split by what reads it. `tips.ts` (term, short text, units,
      field keys; 10.4 KB) is all a HelpTip loads; `articles.ts` (the long
      text, aliases, related, source by id) is joined in by `content.ts` for
      the /help pages (32.3 KB with it); `farmer.ts` (the farm words, whole,
      2.2 KB) is all /farm/words and the translation sheet load. A tooltip
      fetches 10 KB instead of 42, a farmer's words page 2 instead of 42.
      Total 928 → 931 KB on main @ 3ada6d9 (+3: smaller chunks compress
      worse; the guard counts every chunk, so no split lowers it; 934 merged
      over 3af5d05, ceiling 940); largest page chunk 42.2 KB → 41.4 KB (now the Settings
      tab), ceiling 43 → 42. Guards: `content.test.ts` ("the help text
      split"): HelpTip imports only `$lib/help/tips`, the text modules have
      no run-time imports, tips and articles cover the same ids in order.
      Issue #9's last checkbox.

- Since 2026-09-28 every change reaches `main` through a pull request: `main`
  is protected on GitHub (PRs only, admins included) and the git guard hook
  blocks pushes to it (CLAUDE.md, "Working alongside other Claude sessions").
- Demo data: `pnpm dev:db:reset && pnpm seed:demo` rebuilds the dev database.
  It holds three invented catchments, a demo team, two demo users, and client
  catchment if the workbook is present.
- The domain personas (`/persona hydrologist,environmentalist,…`) are ready to
  run against the merged app. See `.claude/personas/README.md`.

## Liability and sign-off (WP-3.13)

Built 2026-09-26: the draft disclaimer, the validation statement with the
known limitations generated from engine-audit.md, and the immutable
professional sign-off on a run, all on the report route
([ui.md § Report](./ui.md#report), [model.md §2.10f](./model.md#210f-validation-statement-and-known-limitations-engine--0312-roadmap-wp-313),
[data-model.md § Sign-offs](./data-model.md#sign-offs-036_signoffsql)).
Left, each with its trigger:

- [x] **`ENGINE_BUILD` from CI** (done, issue #70): `deploy-frontend.yml`
      runs `scripts/release/engine-build.mjs --soak-cases 1600` (the engine
      suite with the soak at 1 600 cases; a failure stops the release), and
      the frontend build injects the record (`__ENGINE_BUILD__`), so a
      released site's validation statement states it
      ([model.md §2.10f](./model.md#210f-validation-statement-and-known-limitations-engine--0312-roadmap-wp-313)).
- [x] **Methodology statement and engine errata** (issue #71, 2026-09-29):
      `docs/methodology/v1.md` (versioned, its SHA-256 pinned by
      `methodology.test.ts`) and `docs/engine-errata.md`, both generated into
      the engine by `pnpm gen:liability`. The validation statement and the
      sign-off statement (`signoff-4`) cite the methodology by version and
      hash and list the errata of the run's engine version. The pack records
      the same (WP-3.14).
- [x] **Pack sign-off** (issue #71, 2026-09-29, 112_evidence_pack):
      `signoff.pack_id` beside a now-nullable `run_id`, exactly one set; the
      pack statement `pack-signoff-1` (the run statement's confirmations plus
      one binding the pack's manifest hash), on a draft pack only
      ([evidence-pack.md](./evidence-pack.md)). A scenario is still signed
      through its run, and the works statement words itself for a scenario.
- [x] **Validation statement panel on the run and the scenario** (WP-3.13
      UI; done 2026-09-27, issue #17): the report's `ValidationStatement`,
      folded shut, in the run's Record group (`#res-validation`) and under
      the scenario's comparison (`liability/ValidationPanel.svelte`, its
      body a lazy chunk; ui.md § Runs & results, § Scenarios).
- [x] **Two-step sign-in on sign-off** (issue #282 built TOTP two-step
      sign-in and requires it of owners, team admins and assessors:
      security.md § Two-step sign-in). Signing a run or a pack didn't
      require it, since a signer is any editor, so a sign-off was only as
      strong as the signer's password. **Decided (operator, 2026-10-01):
      require it of every signer**, since a sign-off is the professional
      record an authority relies on. **Done:** `requireStepUp` after the
      role check in `POST …/runs/:runId/signoffs` and
      `POST …/packs/:packId/signoffs` (`403 mfa_required` / `mfa_step_up`,
      which the workspace's two-step banner picks up), and both reads'
      `cannotSign` say so first (`stepUpRefusal`), so nobody fills in the
      dialog to be refused. Tests: `auth/stepUp.db.test.ts`.
- [x] **Sign-offs in the POPIA data export** (WP-1.13; export done
      2026-09-26, `signoffs` in `GET /auth/me/export`): a sign-off holds the
      signer's typed name and registration; the export and account deletion
      must list them (deletion keeps the row with `user_id` nulled, as the
      professional record, and the privacy notice must say so).
- [x] **Flagged years are capped** (done, engine 1.31.1, issue #70): the
      low-vs-CHIRPS check's examples list every flagged year, so the
      statement does too.

## Evidence report (issue #71)

Built 2026-09-29: WP-2.15 Phase C, the evidence mode of the report route
([ui.md § Evidence report](./ui.md#evidence-report),
[design/evidence-report.md §12](./design/evidence-report.md#12-changes-to-the-roadmap-the-wp-215-build-plan)).
Left, from the design and the persona review (§11), each with its trigger.
"Before the pilot" means before a report goes to the pilot CMA.

- [x] **§ 3 said the WR2012 five-statistic table was "not computed".** It is
      built (CR-28, engine 1.19.0, `summary.calibration.wr2012Fit`) and the
      calibration record shows it. Fixed in the same change: the line now
      prints *Not assessed* only when `wr2012Fit` is null.
- [x] **Applied-for works against the modelled ones** (licensing
      authority). Built (294_wula_reference, report `evidence-26`): the
      scenario's WULA reference (its number and the works as applied for,
      each with a ref), frozen once submitted; each op names the works it
      models (its `works` tag, hashed with the ops); the check warns of a
      proposal tied to no listed works, a tag the list lacks and works no
      change models; page 1 prints the number, the works' refs and the tie,
      A.2 the works in words and each change's works
      ([scenarios.md § The WULA reference](./scenarios.md#the-wula-reference)).
- [x] **The WULA reference on the share link** (licensing authority, public
      participation). A submitted application's share link
      (`app_share_scenario`, 115/291) didn't print the WULA's number or its
      works. **Built (2026-10-30):** 300_share_wula adds
      `wula: { number, works }` to the link's `scenario` object for a
      submitted or decided application, and the share page prints it under
      the changes with each change's **Works *ref***; the works' words are
      the applicant's own, as the description already shown. Its 4 new
      `share.scenario` strings are on the Afrikaans sheet, untranslated
      until the i18n agents run (`pnpm gen:i18n:export af …`). Tests:
      `share/scenario-share-licence.db.test.ts`, `share/links.test.ts`,
      `share/scenario.test.ts`, `e2e/tests/scenario-share.spec.ts`
      ([scenarios.md § The WULA reference](./scenarios.md#the-wula-reference)).
- [x] **Labelled mitigation alternatives** (licence applicant). Built
      (298_scenario_alternatives, report `evidence-26`): an application (or a
      team scenario) cites up to three runs of its owner's other scenarios on
      the same base run, each labelled ("smaller dam", "winter abstraction
      only"), frozen with the ops on submission; page 1 sets each beside the
      application, a column with its value and change against the baseline
      (paired by its own ensemble when it has one), and A.2 lists its
      changes; the runs, ops and hashes are in the manifest
      ([scenarios.md § Mitigation alternatives](./scenarios.md#mitigation-alternatives),
      [evidence-pack.md § Mitigation alternatives](./evidence-pack.md#mitigation-alternatives)).
- [x] **The alternatives' runs in the reproduction bundle** (licensing
      authority). Done (bundle `bundle-3`, still unreleased, extended;
      2026-10-31): the bundle carries each alternative page 1 assesses
      (`runs/alternative-<n>/`: its stored input and results, `alternatives`
      in `bundle.json`), and `checkPackBundle` ties each to the manifest (run,
      engine, ops and hash; its input the baseline's with its ops applied; its
      page-1 cells that read its run's summary, engine
      `alternativeSummaryCell`: `alternative:<n>`) and re-runs it
      (`reproduce:alternative:<n>`), so `pnpm reproduce:pack` and the server
      (one `pack_reproduce_part` each, 302) both do. A `bundle-1`/`bundle-2`
      bundle checks as it did. The bundle download is refused to a viewer
      kept from the volumes when an alternative's run, the assessment's
      background or a member op carries one (`packBundleVolumesWithheld`).
      Tests: engine `bundle.test.ts`, `bundleParts.test.ts`,
      `reproduce-pack.test.ts`, `packs.db.test.ts`,
      `pack-reproduce-parts.db.test.ts`
      ([evidence-pack.md § Reproduction](./evidence-pack.md#reproduction)).
- [x] **EWR rows below each storage or abstraction op** (environmentalist).
      Built (engine 1.33.0, report `evidence-4`): for each proposal op that
      builds or raises storage or abstraction at a node, a page-1 row at the
      first EWR site downstream that isn't the outlet (days its daily EWR is
      not met, the paired band, the Reserve's months met when it has a
      table); works with no site between them and the outlet share one *Not
      assessed* row and an assessor's question
      ([design/evidence-report.md §4.2](./design/evidence-report.md#42-sections)).
- [x] **A no-flow-days row** (environmentalist; the benchmark report's key
      impact is zero-flow time). Built (engine 1.33.0): days the outlet's
      simulated outflow is below 1 L/s (`summary.catchment.noFlow`,
      [model.md §2.9e](./model.md#29e-no-flow-days-and-users-served-in-full-while-an-ewr-site-fails-engine--1320-issue-71)),
      both runs, the longest spell, and the paired band with "worse in"
      (`MemberMetrics.noFlowDays`).
- [x] **A flag for flows below the rule table's lowest point** (G16). A
      natural flow drier than the table's driest point gets a requirement
      scaled down with the flow (model.md §2.9c), below the table's driest
      requirement, which makes those months easier to meet. Durable fix:
      count those months per site and flag them on page 1. **Done:** the
      evidence report counts each site's months with `beyond: 'drier'`
      (baseline and application, `belowTableA/B`), prints them in § 1's site
      strip and flags them as a caution on page 1 with their effect (the
      requirement shrinks with the flow), with the share expected by
      construction when the percentile is from the run. The scaling rule
      itself stays pending the hydrologist (model.md §2.9c).
- [x] **Days a user is served in full while the site fails** (environmentalist).
      Built (engine 1.33.0): per EWR site, not only the outlet, the days each
      unit upstream got its whole demand while the site's EWR failed
      (`summary.servedWhileEwrFails`), in a § 4 table and a "read these
      first" count naming them.
- [x] **The Reserve method's open choices are not in the known-limitations
      list.** Done 2026-09-29: engine-audit rows A1–A7 (below the driest
      point, interpolation, the percentile's source and the ±15 % MAR
      tolerance, the charge source, low flows on base flow, finding a
      high-flow event, capping and counting events), each pending the
      hydrologist, regenerated with `pnpm gen:liability`; plan.md question 17
      and engine-audit's open question 12 carry them. Was: model.md §2.9c lists them as pending the hydrologist (the
      requirement below the driest point scaled or held, linear or log
      interpolation, the percentile from the run or the table, the charge
      source), and the evidence report's G16 flag says so, but
      `docs/engine-audit.md` has no row for them, so the generated Known
      limitations (printed on every validation statement) omit them. Durable
      fix: a **Needs hydrologist** row in engine-audit.md for §2.9c's open
      choices, then `pnpm gen:liability`. Trigger: the next change to the
      engine-audit tables, or before the pilot, whichever is first.
- [x] **The driest month's FDC beside the largest-change month.** Built
      (evidence-3): `EvidenceSite.fdcDriestMonth`, the calendar month with
      the lowest mean natural flow over its complete months in the baseline
      (a property of the river, so neither the requirement nor the
      application moves it); § 1 plots its FDC beside `fdcMonth`'s, one plot
      captioned as both when they coincide (`grid.ts` `fdcMonths`).
- [x] **A cumulative row over other applications on the baseline**
      (licensing authority, s27 "other water users"). Built (evidence-3) as
      a sum, not a combined run: every other application submitted or
      decided with approval, with its newest run of its current ops on the
      baseline (read under the reader's RLS, so a viewer's report lists no
      submitted application and nobody's a draft), each one's own change in
      days below the pragmatic EWR and Reserve months met at the outlet, and
      their sum over those on the baseline's engine, period and runoff model:
      § 4's table and page 1's *Other applications on this baseline, summed*,
      whose basis says it is a sum of separate runs. The durable fix, a
      combined run of every application's ops, is WP-3.11
      (`combineScenarios`, with its conflict rules); the row then reads that
      run instead. Trigger: WP-3.11, which has now landed (engine, backend
      and the Assess together view, issue #287): the switch is the open item
      under [§ Cumulative impact](#cumulative-impact-wp-311).
- [x] **Cancelled ensembles' interim results.** Finding: there are none to
      print. The browser runs an ensemble and stores it only when every set
      has run; a `started` row of `run_uncertainty` holds no summary or result
      (014's check requires both null until complete), so nothing interim
      exists. The ledger now says so for each start not completed (*started,
      not completed: no result stored*, with the note that the app keeps who,
      when and its rule), rather than implying a result was hidden. Storing
      partial results would mean the browser writing them mid-run, which the
      report doesn't need: the cited ensemble is the first *complete* one on
      the declared rule (G4), so an abandoned start can't be cited either way.
- [x] **Appendix C's fixed prompts.** Built (report version `evidence-8`):
      three fixed prompts, purpose and need, mitigation and monitoring
      (engine `evidence/prompts.ts`), answered on the scenario where it is
      edited (**Applicant's statement**, `ScenarioStatement.svelte`) and
      stored on it (`129_scenario_statement`, following the scenario's RLS:
      an editor on a team scenario, only the applicant on an application;
      a decision can't change them). Appendix C prints each with its question,
      the answer verbatim or *Not given*, before the description and run
      notes; a pack freezes them in its manifest, and one drafted before
      `evidence-8` says they aren't part of it
      ([design/evidence-report.md § 4.2](./design/evidence-report.md)).
- [ ] **Appendix C's answers on the shared application page.** The scenario
      share link (`app_share_scenario`, 115) shows the description to the
      public but not the three fixed prompts' answers (purpose and need,
      mitigation, monitoring). Showing them helps the public comment on an
      application; it also publishes the applicant's own words beyond the
      assessor. **Recommendation:** show them, since the description is
      already public and the answers are the applicant's case. Durable fix:
      redefine `app_share_scenario` from its latest body to add the three
      fields, a `share.scenario` i18n round for their headings, and a
      pack-share-style DB test. **Who:** operator, asked on
      [#93](https://github.com/jaredhoward-dev/project-water-management/issues/93).
      **Trigger:** the answer, or the first application shared for public
      comment.
- [x] **A diagonal draft stamp.** Built: a print-only diagonal *Draft · not
      issued* watermark (`position: fixed` in `@media print`, repeated on
      every printed page by Chromium), `aria-hidden` beside the section heads'
      text stamps, until a pack issues the report.
- [x] **Paired bands on each unit's supply (ER4 rest).** Built (engine
      1.33.0): each unit's mean demand and supply in `MemberMetrics`; the
      paired summary bands each unit's share supplied and, with the
      application's own units, their group's, each with its worse-share. The
      applicant's own supply, the other users' rows and § 4's Change column
      carry them; an ensemble stored before 1.33.0 prints *no band* with the
      reason.
- [x] **REC per rule table (ER9).** The site strip prints REC *Not given*.
      Durable fix: `category` and `reference` on `EwrRuleTable` (a settings
      field, a baseline assumption in the diff). **Done:** an optional
      `category` (A–F or a band like B/C) on the rule table: Settings, the
      settings API, `ewrRule.set`, the run-comparison diff and the § 1 site
      strip (*Not given* and the assessor question only when absent). A
      label: no result changes, no `ENGINE_VERSION` bump. No separate
      `reference`: the table's required `source` is the gazette notice.
      The values themselves still wait on ER-D2.
- [x] **Banded FDC (ER5).** Built (engine 1.33.0): each member carries the
      Reserve's FDC check curve per site and month at the table's points
      (`MemberMetrics.reserveFdc`); § 1's chart shades the baseline's 5–95 %
      band (R1) and hatches the application's own curve's (R2), or says why
      there is none.
- [x] **The paired change of the FDC check curve** (engine review of ER5).
      § 1's chart bands each run's own curve (R1 shaded, R2 hatched); the two
      come from the same parameter sets, so they overlap even when every
      pair shifts the curve the same way, and the caption said so. Built
      (report format `evidence-7`): `summarisePaired` bands the per-pair
      difference of the impacted curve at each table point with the share of
      pairs in which the application's flow is lower
      (`PairedSummary.reserveFdcChange`); the evidence document carries it
      per month and point with the runs' own difference and "worse in k of
      n" (`EvidenceSite.fdcChange`), and § 1 prints it as a table under each
      FDC plot (screen and the server-rendered PDF alike), the caption no
      longer apologising for the overlap. A pack issued before `evidence-7`
      keeps its frozen document, with no table and the old caption. No
      `ENGINE_VERSION` bump: no run's output changes.
- [x] **Page x of y footers on the evidence report and the pack's PDF.**
      Built (2026-11-01): the draft's browser print and an issued pack's
      server PDF print the footer (*Draft · not issued* or the pack's stamp
      and verify line, the project, the disclaimer's key point) with "Page X
      of Y." on every page, from the same `@page` margin box as the
      catchment report (`report/printedPage.svelte.ts`, shared by the four
      printable pages). Finding on the way: since issue #70 moved the footer
      from the renderer's `footerTemplate` into the page's CSS, the pack's
      page set an `@page` rule without the footer box, so an issued pack's
      PDF printed no footer at all, though the docs said it did. Tested:
      `evidence-report.spec.ts` and `evidence-pack-pdf.spec.ts` read each
      printed page's text (pdftotext).
- [ ] **The WR2012 five-statistic table's bands (ER6/CR-28)** stay labelled
      indicative until checked in WRC TT 689/690: tracked in
      [§ Calibration research](#calibration-research-2026-09-24) (issue
      #90).
- [x] **Licence impact by year class on page 1 (issue #53 R7).** Built: page
      1 prints the impact report's `LicenceImpactBoard` after the change
      table, the application named as such, from the three daily series the
      page fetches before ready (`loadImpactSeries`), with the full-allocation
      note as the impact report has it. Since 2026-09-30 (report format
      `evidence-5`) the engine builds the board into the document
      (`evidence/impact.ts`) from the series the backend loads, so the draft
      and an issued pack print the same board; the page no longer fetches
      series for it.
- [ ] **The server-rendered evidence PDF.** An *issued pack* is printed on
      the server now (119_pack_render, [evidence-pack.md § The PDF](./evidence-pack.md#the-pdf)),
      from its frozen manifest; the *draft* evidence report on the report
      route still prints from the browser only. Page 1's licence impact
      board is in the manifest since `evidence-5` (2026-09-30), so a pack's
      page and PDF print it. Left: a server render of the draft report
      (`POST …/reports { runId, evidence: true }`, a render scope over the
      baseline, ER1), only worth it if someone asks for a draft PDF by
      email. Trigger: that request.
- [x] **`ENGINE_BUILD` from CI**, which the evidence report's B.1 needs:
      done (issue #70), [§ Liability and sign-off](#liability-and-sign-off-wp-313).

**Evidence packs** (WP-3.14; built 2026-09-29: the table, the manifest and
its hash, the pack sign-off, draft, issue, supersede, withdraw and the public
verify lookup; 2026-09-30: the server-rendered PDF and the reproduction
bundle, [evidence-pack.md](./evidence-pack.md)). Left:

- [x] **The pack view and the verify page.** Built 2026-09-30
      ([ui.md § Evidence pack](./ui.md#evidence-pack),
      [§ Verify page](./ui.md#verify-page)): `routes/projects/[id]/packs/[packId]`
      renders the evidence report from the frozen manifest with the stamp and
      verify line in every section and the footer; `/verify/[[code]]` with the
      in-browser manifest (and, once recorded, PDF) check; Create, Sign,
      Issue, New version, Withdraw and Delete draft; the pack lists on the
      evidence report and the Applications tab and panel; the sign-off dialog
      says the signer's name and registration are public. Axe on both
      (`e2e/tests/evidence-pack.spec.ts`).
- [x] **The server-rendered pack PDF and its hash.** Built 2026-09-30
      (119_pack_render, [evidence-pack.md § The PDF](./evidence-pack.md#the-pdf)):
      issuing queues a `pack_render` job that prints the pack's own page with
      WP-2.15 Phase B's renderer (a render scope over the pack alone: the
      manifest holds the report, so no run is read), stores it in its own
      bucket under its SHA-256 (versioned, Object Lock GOVERNANCE for 10
      years, no lifecycle: operator decision, 2026-09-30,
      [deployment.md § Evidence packs](./deployment.md#evidence-packs)), and
      records the hash once through `app_record_pack_pdf`; verify returns
      it. Recorded *after* issue, not before: only an issued pack's page
      prints its issued stamp, so for the seconds of the render verify
      answers `pdfSha256: null` (the pack view shows the PDF as rendering).
- [ ] **The deployed pack render, end to end** (#92's check, for packs):
      the renderer's put into the Object Lock bucket (its checksum header,
      the default retention applied) is checked only by plan tests and
      MinIO locally. Durable fix: after the first deploy, issue a pack on
      the staging project and confirm the object's retention
      (`aws s3api get-object-retention`) and that the download's SHA-256
      equals verify's. Trigger: the first production deploy.
- [x] **The reproduction bundle and `pnpm reproduce:pack`** (built
      2026-09-30, 122_pack_bundle, [evidence-pack.md § Reproduction](./evidence-pack.md#reproduction)):
      issue builds a deterministic ZIP (`manifest.json`, each run's stored
      inputs and results digest, the input series as CSV, the scenario, a
      README), checks it, stores it under `packs/` and records its hash
      through `app_record_pack_bundle`, which only the issuing transaction
      may call; verify returns `bundleSha256`; `GET …/packs/:packId/bundle`
      downloads it; `pnpm reproduce:pack` re-runs both runs offline and
      compares their results digests. The bundle carries each run's own
      stored inputs rather than the project's `export.json`: those are what
      the runs used, where the export is the project as it is now.
- [x] **Re-run both runs on the server after issue.** Issue checks the
      bundle's files, hashes and manifest but didn't re-run the runs (it
      takes as long as the runs, too long for a request). Built
      (154_pack_reproduce, 2026-10-01): the issue's transaction queues a
      `pack_reproduce` job that reads the stored bundle back, checks it is
      the recorded bytes, runs `checkPackBundle` with the re-run and the
      pack's manifest hash, and records the outcome (`reproduced`,
      `not_reproduced`, `other_engine`, `no_bundle`), the engine and every
      check in `pack_reproduction`, through `app_record_pack_reproduction`
      from that job only. The pack page's bar shows it; verify doesn't
      ([evidence-pack.md § Reproduction](./evidence-pack.md#reproduction)).
- [x] **Re-run a pack again on the server.** The `pack_reproduce` job runs
      once, at issue (3 attempts). When it gives up (the packs bucket
      unreachable for all three) the pack page says the re-run couldn't be
      done, and nothing asks again; and after an engine upgrade nothing
      re-runs older packs on the new engine (one outcome per pack and
      engine is recorded, so the table already holds a second). Durable
      fix: an editor's `POST …/packs/:packId/reproduce`, as
      `POST …/packs/:packId/pdf` asks again for a PDF (queue
      `queuePackReproduce` while no outcome is recorded for the server's
      engine; route inventory, role ladder, mass-assignment and write-route
      entries), with a "Try again" on the pack page. Trigger: the first
      `pack_reproduce` job that goes dead in production, or an engine
      version bump after the first pack is issued. **Decided (operator,
      2026-10-01): build it now. Done:** `POST …/packs/:packId/reproduce`
      (`requestPackReproduce`: idempotent while one is pending, `409` once
      the server's engine has an outcome), `canRerun` and `serverEngine` on
      the pack's `reproduction`, and the bar's **Try again** / **Re-run on
      engine X** (evidence-pack.md § Reproduction, "Re-run again"). Tests:
      `evidence/packs.db.test.ts`, the four route lists,
      `packs/pack.test.ts`, `e2e/tests/evidence-pack-pdf.spec.ts`.
- [ ] **The server's re-run of an issued pack stops below the Node floor,
      but only as a dead job** (2026-12-26, issue #973; this entry was "does
      not look at its Node"). *Done later the same day:* on a Node without
      the fix the `pack_reproduce` and `pack_reproduce_part` jobs read no
      bundle, check nothing and record nothing (`refuseRerunBelowFloor`,
      `backend/src/evidence/packReproduceParts.ts`): they die at once, log
      `pack_reproduce_node_below_floor` at WARN, and the pack's bar reads
      the dead job as "couldn't be done", with the stored error naming the
      Node ([evidence-pack.md §
      Reproduction](./evidence-pack.md#reproduction), The Node floor). What
      is left:
      - *No durable "not checked: runtime below the Node floor" outcome.*
        The state lives in the `job` row (`last_error`) and, for a part, in
        `pack_reproduce_gathering.problems`: it goes when old jobs are
        purged, after which the pack reads `none` again. **Durable fix**
        (needs a migration): a forward migration that widens
        `pack_reproduction.outcome`'s CHECK (154) with `not_checked` (and
        `PACK_REPRODUCTION_OUTCOMES`) and adds a `node_version` column;
        `app_record_pack_reproduction` must then not count a `not_checked`
        row as the engine's one standing outcome (the UNIQUE (pack_id,
        engine_version) and `recordedHere` would otherwise block the real
        re-run), e.g. a partial unique index over the other outcomes; a bar
        state for it in the frontend. **Trigger:** the first `node_version`
        WARN from the worker Lambda in production, or the first
        `pack_reproduce_node_below_floor` line.
      - *One alarm per pack, none for the runtime.* The dead job raises
        `job_dead` and the owners' failed-job alert once per pack issued
        while the runtime is below the floor. A new `job.dead_reason` (394)
        such as `runtime` would stop the per-pack alarm while keeping one
        runtime-level alarm: the metric filter on the `node_version` line
        that § Verification's entry on the Lambdas' Node patch describes (on
        the API, worker and assistant log groups, `hasFix != true`), which
        is not built; `infra/` was not searched for one when this was
        written. Whether a failed-job alert per pack is wanted is the
        owner's call.
      - *Below the floor the server checks nothing, where `pnpm
        reproduce:pack --no-run` still checks the files and the manifest.*
        Whether the server should run those no-run checks there is an open
        question for the owner.
      - *Other server paths run the model on whatever Node the Lambda has*
        (listed, not changed). Each computes with the engine on the API or
        worker Lambda and stores or returns figures people rely on. Below
        the floor they run today with only the cold-start `node_version`
        warning; the defence is the engine's reshaped loops (the `…Over`
        helpers) and the `checkUnitEwr` self-check (`runModelChecked`,
        `runForecastChecked`). For the owner to decide whether any should
        refuse, flag its results, or record the Node version beside the
        engine version (a migration: recording it on a run is what would let
        a pack drafted on a below-floor runtime, whose manifest freezes such
        figures under a valid hash, be told apart when a later re-run
        honestly records `not_reproduced`). *Done 2026-12-26 for
        "Check reproduction" of a saved run* (`backend/src/runs/reproduce.ts`,
        on the API Lambda), the closest to the pack's fault: below the floor
        it re-runs nothing and gives no verdict (`503
        reproduce_node_below_floor`, WARN `run_reproduce_node_below_floor`;
        the panel says *Not checked*). Its answer is stored nowhere (a
        read-only GET), and `not_reproducible` and `inconsistent`, which run
        no model, are still answered. The new 503s count in the
        `cloudfront-5xx` alarm (over 1 % of requests in 5 minutes), so on a
        quiet site one check below the floor can raise it. Still open, a
        verdict from a re-run: `backend/src/runs/uncertainty.ts`, posting an
        ensemble's members, where the API Lambda re-runs a sample
        (`verifyEnsemble`, `verifyPaired`) and refuses the post with `422 the
        posted ensemble does not reproduce` (or `the posted pairs do not
        reproduce`). Below the floor a correct ensemble could be refused:
        nothing false is stored, but the person loses the result (#953;
        trigger: a `node_version` WARN from the API Lambda). The Uncertainty
        panel's own reproduce check (`UncertaintyPanel.svelte`) re-runs in
        the reader's browser, so its V8 decides and the floor can't be
        applied; the engine's reshaped loops are the only defence there.
        Results stored (worker Lambda
        unless said): `backend/src/runs/execute.ts` (`runModel`,
        `runForecastChecked`), every saved run and forecast: `POST …/runs`
        on the API Lambda, the `rerun` and `scenario_run` jobs and the
        callers of `runs/execute.js` (calibration, compare, history, export,
        import, yield, scenarios, assessments' background, the evidence
        report and bundle input); `jobs/handlers/yield.ts` (`firmYield`) and
        `assessment-yield.ts`, firm yields and storage-yield curves;
        `jobs/handlers/assessment.ts`, cumulative impact assessments;
        `jobs/handlers/sweep.ts` and `scenarios/routes.ts` +
        `scenarios/execute.ts` (`runScenario`), scenario runs and sweeps;
        `jobs/handlers/outlook.ts` and `outlooks/store.ts`
        (`runOutlookMember`, `runForecastOutlook`), seasonal and forecast
        outlooks; `jobs/handlers/uncertainty.ts` (`runEnsemble`) and
        `auto-calibration.ts` (`calibration/store.ts`), ensembles and fitted
        GR4J parameters; `jobs/handlers/future-yield.ts`
        (`runFutureYieldAsync`), § 8's future yield, frozen into a pack's
        manifest at draft; `jobs/handlers/alert-eval.ts`, alert rules
        evaluated on stored results (whether it runs the model itself was
        not traced). Not affected: `backend/src/evidence/bundle.ts` at issue
        (`checkPackBundle(…, { rerun: false })`, no model run).
      - *Small:* [api.md § Evidence packs](./api.md) could give the new
        `reproduction.error` wording as an example.
- [ ] **A checkout of a build from before 2026-12-26 has no refusal.** An
      earlier pack's README names its build commit, and `reproduce:pack`
      there re-runs on any Node. Nothing in an old commit can change;
      [evidence-pack.md § Reproduction](./evidence-pack.md#reproduction)
      (The Node floor) says to check `node --version` by hand. Possible
      durable help: the pack page's download panel says the floor beside
      the link for every pack, old or new (frontend text, not in the
      bundle).
- [ ] **Move the bundle's build to a job if issue nears the timeout.** The
      bundle is built in the issue's transaction today, estimated 5–10 s at
      300 outputs × 30 years a run
      ([evidence-pack.md § Reproduction](./evidence-pack.md#reproduction)).
      If a catchment's issue ever nears the API's 30 s, the build moves to
      a job (the `pack_reproduce` job's place, before its check). Trigger:
      an issue slower than 15 s in the API's logs.
- [x] **Errata found after issue on verify.** Verify lists the errata the
      manifest recorded when the pack was drafted; one found later, for the
      same engine version, isn't shown. Built: `app_verify_pack` (132) also
      returns each run's engine and its fit's, which the API turns into
      `errataFoundSince` (`errataFor` over the current list, less the
      recorded ids) and never returns itself; the verify page lists them
      under "Errata found since issue", and the pack's page in its unprinted
      bar (on a draft, "found since this draft was made"). Issue refuses a
      draft with any (`409` `pack_errata_since_draft`, the checklist's
      `errataRecorded`): draft it again, which records them. The manifest, its
      hash and `errata` are unchanged
      ([evidence-pack.md § Verification](./evidence-pack.md#verification)).
- [x] **Applicants' access to their own application's packs** (WP-3.15):
      done in `131_applicant_packs` (2026-09-30, issue #71). Issuing stays
      with the editors. An application's parties (its owner and whoever they
      shared it with) read its issued, superseded and withdrawn-after-issue
      packs, never a draft, through `SECURITY DEFINER` functions rather than
      a row policy (the manifest names every unit, and RLS can't hide a
      column): verify's fields, a pack link's figures and D2's units (their
      own by name, the others downstream of the application under the names
      the results view gives them, with their change in whole points; none
      when a baseline assumption changed). `GET
      …/scenarios/:sid/packs[/:packId]`, the Application panel's list and
      the applicant's pack view ([evidence-pack.md § Applicants](./evidence-pack.md#applicants)).
      `app_share_link_creatable` / `_visible` let the application's owner
      link their own issued pack and list and revoke the links they made.
- [ ] **Send a pack to the authority's own address, not only its members.**
      `POST …/packs/:packId/send` (licensing build item 13, 2026-10-01)
      emails only members marked as acting for the responsible authority,
      with a link to the pack's page that needs them signed in.
      `settings.responsibleAuthority` (163) holds no address, and a link that
      opened the PDF and bundle without signing in would be a new way out of
      the app for every unit's figures. Durable fix: an
      `authority.email` in the settings, set by the owner, and a single-use,
      time-limited delivery token (stored as its hash, like a render token)
      that downloads exactly that pack's PDF and bundle once, recorded in
      the history; the operator agreement then names the authority as a
      recipient. Trigger: an authority whose assessors won't hold accounts,
      or counsel's answer on the D1 hosting question.
- [x] **An anonymised printable copy of the pack for its applicant.**
      Built 2026-10-01 (165_applicant_copy; licensing build item 12,
      provisional position, pre-counsel research, 2026-10-01): a party of
      the application asks for it on their pack view (`POST
      …/scenarios/:sid/packs/:packId/pdf`), an `applicant_pack_render` job
      prints that view as them in the server renderer (a render session that
      reads that one page, render-token purpose `applicant_pack`), stores it
      beside the pack's PDF under `applicant/` and records its own SHA-256
      once (`evidence_pack_applicant_copy`); `GET …/pdf` downloads it. The
      printed page says it is a derived copy, not the pack, with the pack's
      code, manifest hash and verify address
      ([evidence-pack.md § Applicants](./evidence-pack.md#applicants)).
- [x] **"Pack issued" notices** (Mailpit locally, SES in production) to the
      project's editors and the scenario's owner: built 2026-09-30
      (133_pack_notices, `backend/src/evidence/notices.ts`). Issuing a pack,
      or withdrawing one that was issued (with its reason), emails the
      project's editors and owners and the application's owner, never the
      actor; a supersede is told in the new version's email, and a draft
      withdrawn is told to no one. Queued in the route's transaction, sent
      by the tick as each recipient under RLS, with the role and address
      checked again at send; the email carries the version, the short code,
      the verify link and the recipient's own view of the pack (the
      applicant's is their copy, 131_applicant_packs), never a figure
      ([evidence-pack.md § Notices](./evidence-pack.md#notices)). The
      Afrikaans words went through the i18n translator and checker (the
      native speaker's review is pending with the rest, § Afrikaans).
- [x] **"Pack issued" emails: no opt-out, and a rare duplicate** (from #71;
      operator, #93). They have no opt-out, like report-ready emails, and
      if SES accepts an email but the call times out the retry can send a
      second copy, as the alert emails can. **Accepted (operator,
      2026-10-01)**: they are service messages to the people accountable
      for the pack ([evidence-pack.md § Notices](./evidence-pack.md#notices)).

## Alerts (WP-2.13)

- [x] **SES suppression turns a person's alerts off, with a banner.**
      Built (057_alert_followups, `mail/suppression.ts`, `infra/ses.tf`):
      the configuration set publishes bounces and complaints to SNS
      `ses-events` → SQS `mail-events` → the worker, which flags the
      address (`app_user.mail_suppressed_at`) and pauses the person's alert
      emails; the account and alert pages show a banner with **Turn alert
      emails back on** (`POST /me/alerts/resume`, which also takes the
      address off SES's suppression list, once a day). Paused rather than
      set to `off`, so the person's choices come back as they were. A
      dedicated queue, not the jobs queue: the worker trusts each queue for
      its own kind of message only. Locally: `pnpm dev:mail:bounce <email>`.
      The Terraform is plan-tested, not applied (Phase 6).
- [x] **End-to-end through Mailpit.** Built in English:
      `e2e/tests/alerts-mailpit.spec.ts`. A synthetic 14-day dry forecast,
      run and published, takes a farm's dam below the WUA's level (set
      between the dam today and the forecast's lowest, so the forecast is
      what crosses); one worker tick (`runJobsTick`) mails the farmer
      through Mailpit; the spec reads the email through Mailpit's API (the
      farm and the forecast named, no other farm, the RFC 8058 headers at
      the API with the link's token), opens its *Stop these emails* link
      signed out, and checks the next crossing mails the WUA but not the
      farmer. It needs `pnpm dev:mail:up` and skips without it locally,
      never in CI (`server-report.spec.ts`'s rule). It runs once per language,
      English and Afrikaans (next item).
- [x] **Alert wording in Afrikaans.** Every `mail.alert.*` key and the
      alert and unsubscribe pages are in Afrikaans (§ Afrikaans), and
      `LANGUAGES` in `e2e/tests/alerts-mailpit.spec.ts` has its `af` entry:
      the Mailpit e2e checks the Afrikaans mail and the unsubscribe page on a
      phone set to Afrikaans.
- [x] **Staleness for series an API key sends, and units short on an
      automatic publication (issue #120).** Built (141): a `data_stale` rule
      per series an API key writes (`alert_rule.series_id`, 2 days by
      default, from the series' last non-blank day; listed under **API data
      behind**, marked "(no API key sends it now)" once a person writes over
      the key's days; a hand-uploaded series gets none), and the
      `farms_short` kind, staff only, on publications an auto run made
      (`run_publication.auto`). The one Afrikaans line not yet re-translated
      after the rename, `mail.alert.stale.seriesWhat` ("API data behind"),
      is on the translation sheet and goes out in English until it is.
- [x] **Per-feed staleness levels.** Built (057 `alert_rule.feed_id`):
      one `data_stale` rule per feed, each at its own level past that
      feed's usual delay, with a default per source (CHIRPS 3 days,
      CHIRPS-GEFS 2, DWS 30: `SOURCES[source].staleAlertDays`); the rule
      editor lists them under **Data feeds behind**, and a feed added once
      they are on gets its rule at its source's default. 051's
      catchment-wide rules became one per feed at the same level, in place
      (history kept); a catchment with no feed keeps its choice until its
      first feed adopts it.
- [x] **Farmer feedback** (the roadmap's recommendation before
      WhatsApp/SMS; issue #74): built (151). Every alert email and digest
      asks "Was this alert useful?" with two plain links, Yes and No, to a
      public page (`/alerts/feedback`) that preselects the answer, takes an
      optional comment and stores nothing until **Send**; a single-purpose
      token (its own HMAC label beside the unsubscribe token's) answers only
      its own email, for 30 days. Editors see the answers counted per kind
      and the comments, without names, under the rule editor. Kept: an
      answer 1 year, an unanswered link 30 days; in the data export,
      deleted with the account; Privacy §3, §4, §5 and §7 (LEGAL_VERSION
      2026-10-01). ~~SES open and click tracking~~: **dropped**
      (fact-check 2026-09-30). Privacy §3 says "We do not use analytics,
      advertising or tracking tools", and an open pixel is exactly that;
      open rates are unreliable too, since some mail apps fetch images on
      their own. No alert email carries an image, a pixel or a tracked link.
- [ ] **A farmer's own dam alert level** (issue #51, the farmer persona:
      "40 %, chosen by me, before my planting decision"). The page now
      shows the WUA's level for each farm (`AlertChoice.threshold`), but only
      the WUA sets it (`alert_rule`, one per farm, editors). Letting a farmer
      pick their own warning level (a per-subscription threshold on
      `alert_subscription`, beside the WUA's) is a
      decision for the WUA, not a build: an alert at a farmer's level is
      still the model's estimate, and a level above the WUA's could read as
      an earlier restriction. Trigger: the client decides whether farmers
      may set their own level (plan.md §9 questions).
- [ ] **WhatsApp / SMS** (optional, after Step 2; issue #74). Likely the
      right channel for South African farmers, but more than a transport
      beside `mail/transport.ts` (fact-check 2026-09-30). Before it can be
      built:
      - `alert_subscription.channel` is limited to `'email'` by a check
        constraint (`051_alerts.sql`): a migration widens it, and the
        preferences, the fan-out and the worker learn a channel per person
        (with a phone number, a new piece of personal information: the
        privacy notice, the export and deletion).
      - **Meta as a new sub-processor** (WhatsApp Business Platform): the
        operator agreement and Privacy §5 name it.
      - **A POPIA s72 cross-border transfer**: Meta processes outside South
        Africa, so Privacy §6 needs its own s72 basis and safeguards.
      - **Templates approved in advance**: WhatsApp's business-initiated
        messages are pre-approved templates, so every alert's wording (both
        languages, the liability lines included) is submitted and approved
        before it can be sent, and changing it means approval again.
      - **Cost**: utility templates are about R0.12 a message from
        1 October 2026, per message, so the daily cap and the digest matter
        for the bill too; an SMS fallback costs more.
      Trigger: farmers ask for it after a season of email alerts in
      production (#92); the "Was this useful?" answers are the evidence.
## POPIA and the Step 2 release (WP-2.16)

The questions for the client's information officer are in [issue #90](https://github.com/jaredhoward-dev/project-water-management/issues/90)
(§ For the client's information officer), with what each answer changes in
the code in a comment there; the operator's actions (registering the
information officer, the signed operator agreement) are the go-live gates in
[issue #103](https://github.com/jaredhoward-dev/project-water-management/issues/103).
Issue #48 closed 2026-09-28 with its engineering done.

The Step 2 release-hardening pass (2026-09-26,
[step-2 § WP-2.16](./roadmap/step-2-shared-catchment.md#wp-216-release-hardening-for-step-2))
documented what is true today in
[security.md § Personal information](./security.md#personal-information-popia)
and fixed what it could in code (048_account_deletion). These need the
client, its information officer or legal, and none is a code change on its
own. Loop in the CISO or security analyst before acting on any of them.

- [x] **Privacy notice for farmers and members.** What is collected (the
      security.md table), why, who sees a farm's figures (D1, FV-D5), the
      retention periods, the rights and how to exercise them, and the
      responsible party's contact. Needs the client's information officer
      and the Afrikaans translation (WP-2.5). Then a link on sign-up, the
      invite email and the farm view. Trigger: **blocking** before the first
      farmer is invited on production. **Done 2026-09-27:** `/privacy` and
      `/terms`, linked from sign-up, the invite emails, the sign-in pages
      and the farm menu, with the consent record (087) and re-acceptance
      (2026-09-28); counsel review is gate D in legal-status.md (#103).
- [x] **Confirm the lawful basis** for each row marked *(confirm)* in
      security.md. **Provisional positions taken (pre-counsel research,
      2026-10-01):** accounts on contract, s11(1)(b); memberships, farm
      links, notes, the audit log and alerts on the client's legitimate
      interest, s11(1)(f), with the s11(3) objection built in (leave the
      project; the alert unsubscribe); records kept under s14(1)(b); "and
      duty to keep" dropped from Privacy §4. Alerts are service messages,
      not direct marketing (s1, s69): `mail/alerts.content.test.ts` holds
      their links to an allowlist, and SES open and click tracking stays
      off. Privacy §4 and §10, security.md § Personal information,
      `LEGAL_VERSION` 2026-10-02. The client's information officer may still
      override them by written instruction (operator agreement cl. 3).
- [x] **The client's privacy contact on the farm page and in invitations**
      (POPIA s18(1)(b) for project data). Done (168_team_privacy_contact;
      provisional position, pre-counsel research, 2026-10-01): a team's
      admins set a privacy contact (name or office, email, optional postal
      address) in Team settings; farmers read it from the farm menu's "Who
      decides about your farm's information" (`GET
      /projects/:id/privacy-contact`), and invitation emails to the team or
      its projects name it. Privacy §2 points there. A project without a
      team, or a team that hasn't set one, still relies on operator agreement
      3A.1(b) (the client's own notice); the page then says to ask the
      inviter or the WUA.
- [ ] **Operator agreement** (POPIA s20–21, gate B in #103) between the client as
      responsible party and the operator: security measures, sub-processors
      (AWS), breach notification to the client. Who: operator + client
      legal. Trigger: before production holds client data.
- [x] **Hosting region and transfer.** `af-south-1` keeps the data in South
      Africa; any other region is a transfer under s72 and needs the client's
      agreement. Trigger: the region choice in § Blocking releases. — *Done:
      production runs in af-south-1 (live since 2026-10-05, the AWS bootstrap
      item there), so no s72 transfer arises from hosting.*
- [x] **Data-subject export** ("download my data", plan.md Phase 7;
      2026-09-26). `GET /auth/me/export` and the Account page's **Download
      my data**: the account, memberships, farm links with their published
      figures and registered volumes, notes, sign-offs, invites to the
      verified address, alert and report choices, and the audit events by or
      about the person, the RLS-hidden parts through
      `app_subject_export()` (054_subject_export.sql). One a minute per
      account. `auth/export.ts` `USER_FK_COVERAGE` classifies every foreign
      key to `app_user` (guarded by `export.db.test.ts`). The privacy notice
      (above) must say it exists.
- [x] **Self-service account deletion, and evidence that names its maker.**
      Done: operator path (138) and self-service (143, issue #112), as
      below; what still waits on #90 is named at its end and tracked in the
      items that follow.
      **Operator path done (138, issue #112):** deleting an account keeps
      the evidence it made (project, team, run, ensemble, nomination,
      scenario, import) with the maker cleared, deletes a started ensemble
      and draft applications, and refuses only the sole owner or admin until
      handed over (deployment.md § Runbooks, item 7; Privacy §7 rewritten,
      `LEGAL_VERSION` 2026-09-30). **Self-service done (143, issue #112):**
      `DELETE /auth/me` (the password again, through the sign-in lockout;
      `409 account_sole_holder` naming the projects and teams they alone own
      or administer; an audit event per project and team; an email of what
      was done, s24(4)) and the Account page's **Delete my account** dialog,
      in English and Afrikaans, with `account-delete.spec.ts`. What is left
      of #112 waits on the information officer (#90): confirming the rule,
      and the items below (deleted notes' bodies, backups after an erasure,
      D12, the lawful bases). Trigger: the #90 answers.
- [x] **Two owners leaving a project (or admins a team) at the same moment
      can leave it with none** (2026-10-01, PR #320). The member routes lock
      the owner (admin) rows before `assertNotLastOwner` /
      `assertNotLastAdmin`, and migration 149 has the keep-owner and
      keep-admin triggers take a per-project (per-team) lock before counting;
      `last-owner-race.db.test.ts` forces both orders.
- [ ] **A DWS or CMA responsible party keeps the maker's name** (National
      Archives Act s13(2)(a), operator agreement 3A.2). **Built 2026-10-01
      (161):** the operator-set `team.public_records` keeps the name in that
      team's project history after account deletion, and the team and its
      projects are kept until `team.records_disposal_confirmed_on`
      (provisional position, pre-counsel research). Left: Privacy §7's
      sentence for such a team ("If the organisation responsible for a
      project is a government body that must keep its records by law …, your
      name stays in that project's history after your account is deleted"),
      a `LEGAL_VERSION` bump with it and an email to that team's members
      first (Privacy §12). Trigger: the first DWS or CMA client signs 3A.2.
- [x] **Retention of deleted notes' bodies.** Done (158_note_purge.sql;
      provisional position, pre-counsel research, 2026-10-01): a deleted
      note's text and earlier texts are erased 90 days after deletion by the
      tick (`app_purge_deleted_notes`, `DELETED_NOTE_RETENTION_DAYS`); the
      `note.deleted` event stays; a note on a scenario or pack past draft is
      kept hidden with the licence record. Privacy §7, security.md,
      data-model.md § Notes. A dispute before day 90: the client instructs
      the operator in writing to copy the note out first (no legal-hold
      feature until one is asked for).
- [x] **Backups after an erasure.** Done (provisional position, pre-counsel
      research, 2026-10-01): backups age out (≤ 35 days) and a restore
      re-applies erasures and revocations before traffic is back.
      `erasure_log` (159) keeps the id of every deleted account, project and
      team for 40 days, written by triggers so both deletion paths are
      covered; the restore runbook's step 6a reads it, and the audit log's
      revocations, on the old instance (deployment.md § Restoring the
      database); `account_deleted` now logs the account id for the case
      where the instance itself is lost; the old instance's final snapshot
      is taken only if needed and deleted within 30 days; the teardown
      snapshot is kept 90 days after the shutdown notice. Privacy §7,
      operator agreement 5.8 and 10.2, infra/README.md § Tearing down.
- [x] **D12 confirmation** (2026-10-01, provisional position, pre-counsel
      research). Pseudonymising is enough: s24(1)(b) reaches only what s14
      no longer authorises, and s14(1)(b) authorises the audit trail. The
      events stay, treated as personal information (not de-identified).
      Migration 160 also blanks the deleted account's masked address in
      invitation entries (`app_mask_email`, paired with `maskEmail` by
      `mask-email.db.test.ts`); Privacy §7 says so. If counsel wants the
      events de-identified, the remaining step is clearing `subject.userId`
      and node names in events about the person.
- [x] **Personal-information incident procedure** for the "a farmer sees the
      wrong farm" runbook (deployment.md § Runbooks, item 4): who at the
      WUA decides on notifying the Information Regulator and the data
      subject (s22), and in what time. Who: client. Trigger: before go-live.
      **Drafted:** [legal/incident-procedure.md](./legal/incident-procedure.md);
      the WUA's named decider goes in each operator agreement.
- [x] **The ingest hold's outlier limit still counts a key's earlier
      pushes.** Fixed in 053_series_key_days.sql: `series_key_days` records,
      per (series, key), the days a key changed that nobody has written
      since (a person's or a feed's write releases them, a replace releases
      all), and `series/hold.ts` `limitWithout` leaves them out. Tests:
      `ingest/ingest.db.test.ts` (a key pushing in batches can't raise its
      own limit; another key's and a person's days still count),
      `series/hold.test.ts`.
- [x] **The ingest hold has no reference for a series one key fills.**
      Fixed in 056_accepted_series.sql: `run_input_series.series_id` records
      which series each input of a run was read from, and when the series
      without the key's days is too short to judge by, the limit comes from
      the latest manual run's input of that series (what a person accepted;
      `limitFrom: 'accepted'`). Until a manual run has read the series the
      limit is deliberately the key-shaped one (`limitFrom: 'own'`, said in
      the held event, the response and the History line): security.md §
      API keys gives the reasoning. Tests: `ingest/ingest.db.test.ts`,
      `series/hold.test.ts`.
- [x] **Deleting an assessor's account is refused (session B, WP-3.3).**
      Fixed in 052_scenario_decider_deletion.sql: `scenario_guard` (from
      045's definition) lets an update through untouched when its only
      change is `decided_by` becoming NULL and the account it named no
      longer exists, which only the foreign key's `ON DELETE SET NULL`
      produces. While the account exists, clearing or changing
      `decided_by` is still refused. `auth/account-deletion.db.test.ts`
      covers both.
- [x] **Persona verdicts and load checks** ([issue #51](https://github.com/jaredhoward-dev/project-water-management/issues/51)):
      the six personas' verdicts are in step-2 §9 "Build verdicts" (first
      pass 2026-09-28, fixes in #127, #129, #130, #134, #135 and the PR that
      closed #51, re-checked at 81db5ed), and the 60-farm load timings in
      step-2 WP-2.16 "Load checks" (manual run ≈ 8.7 s on the API Lambda,
      under the 10 s trigger; storage flat over 30 days).
- [x] **Hold a key's pushes into a short series?** A series with fewer than
      100 non-zero days has no outlier limit, so a key's push into it is
      checked for negatives only (security.md § API keys, Limits). Holding
      every such push is safer but holds a new logger's automatic runs
      until a person runs the model, every day, for months on a dry rain
      record. Who: operator,
      [#93](https://github.com/jaredhoward-dev/project-water-management/issues/93).
      Trigger: before the first gateway key is issued on production.
      **Decided (operator, 2026-10-01): hold auto-publish only (option b),
      keep automatic runs (option a). Done:** a key's push with no outlier
      limit records `series.unchecked` and answers `autoPublishHeld: true`;
      its automatic run runs, and `autoPublish` publishes none while such an
      event is newer than the latest manual run (`series/hold.ts`
      `uncheckedSinceLastRun`); the History says "Paused automatic
      publishing". Tests: `ingest/ingest.db.test.ts`,
      `history/timeline.test.ts`.
- [x] **The WUA's cut % beside its own notice.** The farm page and `/share`
      showed "a 20 % cut in registered water use" only when the WUA wrote no
      notice text; the alert email shows both. Make them agree (both, or
      neither). Who: operator,
      [#93](https://github.com/jaredhoward-dev/project-water-management/issues/93).
      **Decided (operator, 2026-10-01): both everywhere**, since the % is the
      WUA's decision and the notice its explanation. **Done:** `noticeCard`
      (farm page) and `shareNotice` (`/share` and its printed member
      summary) show the line whenever a % was published. Tests:
      `farm/cards.test.ts`, `share/share.test.ts`, `farm-view.spec.ts`,
      `share-links.spec.ts`.
- [x] **A stale EWR-forecast alert says nothing.** A firing
      `ewr_forecast_fail` event is left as it is while its forecast is behind
      the recorded rain (`alerts/evaluate.ts`, by design: a stale forecast
      neither opens nor clears), but when no new forecast is made (the
      forecast feed failing) the workspace's Active alerts showed it as
      current. Done: the API's `forecastOutOfDate` (derived at read time,
      `newestForecast`; api.md § Alerts) puts "Forecast out of date: made …
      on the rain recorded to …, but rain is now recorded to …" under the
      event on Active alerts (ui.md § Alerts), and a mail of it sent
      meanwhile says the same (`mail.alert.ewr.outOfDate`). The farm page
      and the farmer alert pages show no EWR event (staff only).
- [x] **A log of restriction decisions** (WUA persona, 2026-10-30): which
      restriction the WUA published, when, and by whom, for members and the
      CMA. The Restriction log (`?tab=restrictions`, linked from the
      Publication panel; `GET /projects/:id/restriction-log`) lists every
      publication and notice change from the decision log's audit events,
      which outlive the 12 publications `run_publication` keeps, so no
      migration was needed. Viewers and above, as the audit log is; farmers
      read the notice in force on their farm page ([ui.md § Restriction
      log](./ui.md#restriction-log-tabrestrictions)).
- [x] **One guard for views over a run's stored series** (2026-10-03).
      `scripts/guards/check_forecast_cut.mjs` (`pnpm test:guards`) lists every
      reader of a run's stored series (the frontend's `api.runs.series`, the
      bulk route and a share link's series; the backend's `FROM run_series`;
      every SQL function whose latest definition reads it), how each treats a
      forecast run (cut, band, whole, never, …) and the code that shows it,
      and fails on an unlisted reader, a changed count or lost evidence. It
      caught five, now fixed: a share link's chart averaged a published
      forecast run's forecast days into the river's months (190 cuts
      `app_share_series`); River & reserve counted forecast days below the
      EWR; Compare runs' overlay read out and differenced the forecast days,
      with no band; the report's licence-impact board counted them; the
      runoff stores chart and the printed report's two charts had no band.

## River network layer at full HydroRIVERS scale (round 4 readiness, perf-hunt)

Measured on a scratch database with 300 000 synthetic reaches spread over
South Africa (2026-10-02): `GET …/map/rivers` for a 2° × 2° box runs two
sequential scans of `river_reference`, the bbox query (21 ms: the btree
`river_reference_bbox_idx` on `(min_lon, max_lon, min_lat, max_lat)` can't
serve a four-sided overlap, so the planner skips it) and `riverDatasets()`'
`count(*) … GROUP BY dataset` (25 ms), on every pan. Fine at South Africa's
network; linear in the table, so a much slower request if the operator loads
all of Africa. `GET …/map/stations` counts its datasets the same way.

- **Durable fix:** in one migration, an expression GiST index on
  `box(point(min_lon, min_lat), point(max_lon, max_lat))` (core Postgres, no
  PostGIS) with the query written as `box(...) && box(...)`, and a small
  per-dataset summary table (dataset, count) the loader (`loadRivers.ts`,
  `loadGaugeStations.ts`) writes in its transaction, read instead of the
  count. Measure before and after with `EXPLAIN (ANALYZE, BUFFERS)` at a
  million rows.
- **Trigger:** a river network of more than about 500 000 reaches is loaded,
  or the layer's request shows above 100 ms in the API's logs.

## Round-4 input hardening (map data, geometry, compute caps)

What the round-4 `sec-input` pass fixed is in docs/security.md (§ Input
handling: Delineation, Map data files, Geometry cost). Left open:

- [x] **A work budget on summing a polygon over a grid** (2026-10-03).
      `eachBand` counts the vertices it clips and throws `GridWorkExceeded`
      past `GRID_WORK_BUDGET` (8 million, about a second);
      `gridShares` and the CHIRPS `boundaryCells` answer it as a problem
      ("too detailed … simplify it"). Halving can't help a comb whose teeth
      run its full height (every row holds every vertex: measured 15 s at
      2 000 rows, so minutes at 20 000), so a budget is the fix, not a
      cleverer order; the comb is refused in about 0.3 s
      (`geo/clip.test.ts`, `feeds/boundaryCells.test.ts`).
- [x] **Nested holes** (2026-10-03). Refused since 8e623dad4 through
      `polygonsOverlap`, but pairwise: 4 900 holes side by side were
      refused as too complex. `holesNested` (`geo/geojson.ts`) sweeps the
      holes' boxes by longitude and tests a point-in-ring only where one box
      holds another, against the ring indexed into latitude strips (GEOS's
      IndexedNestedHoleTester), under `GEO_MAX_SWEEP_STEPS`; tested with
      nested and side-by-side crafted holes, a 20 000-vertex C-shaped hole
      round 3 600 small ones, and 4 900 holes (`geo/geojson.test.ts`).
- [x] **Pin the GDAL image by digest.** `bin/tiles-dev.sh water` runs
      `$GDAL_IMAGE` (`ghcr.io/osgeo/gdal:ubuntu-small-3.11.3`) by tag when
      gdalwarp isn't installed; `pnpm check:pins` doesn't cover it. Pin it
      `@sha256:` and add it to the pins guard. Trigger: the next change to
      that script. **Done 2026-10-03:** pinned to the tag's multi-arch index
      digest, and `check:pins` (`scriptImageProblems`) refuses any
      `*_IMAGE` default in `bin/*.sh` without one.
- [x] **Pin the local-dev service images by digest** (round 2, 2026-10-03).
      `docker-compose.yml` named Postgres, Mailpit and MinIO by tag only.
      **Done:** each is `image:tag@sha256:…` (the tags' multi-arch index
      digests from `docker buildx imagetools inspect`), and `check:pins`
      (`composeImageProblems`) refuses an `image:` without one. Dependabot's
      docker-compose entry moves tag and digest together. The label fonts'
      archive (`bin/tiles-dev.sh fonts`) is held to a SHA-256 in
      `bin/source-checksums.sha256` as well as its commit (maps.md §
      Checksums).
- [x] **CI's Postgres service image floats.** Resolved (issue #521, 2026-10-11): CI no
      longer has a Postgres `services:` entry; db-test and the e2e shards start
      docker-compose.yml's own pinned image from a cached tarball
      (`scripts/ci/service-image.sh`), so it can't drift from local dev's.
      Originally: `ci.yml`'s two `services:
      postgres` (db-test, e2e) run `postgres:17-alpine` by tag, while
      docker-compose.yml pins it by digest, and Dependabot's github-actions
      ecosystem doesn't update service images. Durable fix: pin both to
      compose's digest and have `check:pins` require they equal
      docker-compose.yml's postgres image, so a Dependabot compose PR fails
      until they move with it. Trigger: the next Postgres image bump, or the
      next change to ci.yml's services.
- [x] **No published checksums for the downloaded sources.** HydroRIVERS'
      zip, JRC GSW's tiles, dPET's yearly files and the Protomaps/Mapterhorn
      builds have no checksum the scripts verify (whether each publisher
      offers one was not checked in this round); the scripts are HTTPS-only (redirects
      too) and the readers fail closed, and the production load hashes
      what the operator prepared. Trigger: any of them starts publishing
      checksums. **Done 2026-10-03:** checked per publisher (maps.md §
      Checksums): HydroRIVERS, GSW and dPET publish none, so their whole
      files are held to SHA-256s in `bin/source-checksums.sha256`
      (HydroRIVERS and the six default GSW tiles pinned, dPET recorded on
      first fetch); Protomaps and Mapterhorn publish whole-archive MD5s that
      a ranged `pmtiles extract` can't use.

## Placing a click on the DEM's channel (hydrologist persona findings 4, 7, 13; delineate-5)

- [x] **A head reach's upper-end area is a constant.** `reach.ts` takes
      HydroRIVERS' stated 10 km² threshold (`HEAD_KM2`) for the upper end
      of a reach nothing flows into. Where the DEM drains well under that at
      the head (4 of 27 matched head-reach clicks, 2026-10-03,
      [delineation-snapping.md § sixth experiment](./design/delineation-snapping.md#clicks-on-the-red-lines-gullies-and-the-head-of-a-reach-sixth-experiment-delineate-5)),
      a cell 300–900 m down the line still fits the band better than the
      click's own. Durable fix: read the head's area from the DEM at the
      reach's first vertex (the matching cell there) instead of a constant,
      or match head reaches only within the snap radius. Trigger: the next
      Delineate accuracy round, or a client report of a dam wall placed
      below itself. **Done 2026-10-03 (`delineate-11`, `start-13`):** the
      area is read from the routed window by climbing the DEM's channel from
      the cell the constant matches to its cell nearest the reach's first
      vertex (`place.ts` `expectedOnGrid`), the constant kept where the
      window can't say. On 180 head-reach clicks slides down the click's own
      channel fell from 6 to 3, within 250 m rose from 89 to 95; reading the
      most-drained cell near the vertex instead was rejected (hillside
      cells), and matching only within the snap radius turned 41 of 90
      clicks into asks
      ([delineation-snapping.md § The head reach's upper end](./design/delineation-snapping.md#the-head-reachs-upper-end-seventh-experiment-delineate-11)).

## Licence terms and appeals (issue #523 G3, G4, 2026-10-12)

Built: a licence issued records its granted terms, which count in cumulative
impact in place of the changes applied for (227_licence_terms); appeal
events after a decision, append-only (228_decision_events). Left open:

- [ ] **"Lapsed / deemed withdrawn"** (the licensing assessor's review, §
      Outcome words (D14)): an application that misses GN R267's time limits
      ends without a decision, so it isn't an event after one and doesn't fit
      `decision_event`. Today the assessor can only leave it submitted, or the
      applicant withdraws it. Durable fix: a fifth outcome word (or a
      `withdrawn` status the authority records, with the regulation it lapsed
      under) in `scenario_outcome_check`, `SCENARIO_OUTCOMES`, the labels and
      the evidence report's outcome words, through counsel as D14 was.
      Trigger: the pilot authority's first lapsed application, or counsel's D14
      review.
- [x] **Share links don't print the terms.** A decided application's
      read-only share link (`app_share_scenario`, 115) shows the outcome and
      note but not the granted terms or the appeal events. (§ 4 of the
      evidence report now says a licence's run applied its licensed terms,
      `terms: 'licensed'`, `evidence-20`.) Durable fix: add the terms and
      events to the share projection. Trigger: a pilot reader of a share
      link asking which terms were granted. Done (291_share_licence_terms):
      `app_share_scenario` adds the granted terms, the events (never who
      recorded them) and the licence's standing, and the share page prints
      them in The decision card; another unit's registered volume is left
      out of every list of ops on a link, applied ops included, by the SQL
      function itself (`app_share_kept`), the API filtering again.
- [x] **The licensed-terms run isn't made for the assessor.** An issued
      licence whose granted terms differ from the ops applied for, or one
      varied on appeal, counts in § 4's table only once someone runs its
      licensed terms (**Run the licensed terms**). Since `evidence-20` the
      report names every such licence (`cumulative.notRunNote`), so nothing
      drops out silently, but the assessor still has to run it. Not built
      with the decision: a scenario run is an engine run on the request path
      (`scenarios/execute.ts` `runScenario`), and no job kind runs a scenario.
      Durable fix: a `scenario_run` job kind (migration for the `job.kind`
      CHECK, a handler that stores the run as the deciding member, cost caps
      as for the other kinds) queued by `…/decide` with changed terms and by
      a `varied` appeal event. Trigger: a pilot assessor's report showing the
      line, or a second report-request feature that needs a scenario run off
      the request path.
      Built (293_scenario_run_job): `…/decide` with changed terms and an
      appeal event that leaves terms in force with no run (a variation)
      queue a `scenario_run` job (`scenarios/licensedRun.ts`,
      `jobs/handlers/scenario-run.ts`) that stores the run as the deciding
      member, one pending per scenario and at most 5 per member; the
      Application panel shows it where the button is, and the button still
      works ([scenarios.md § Applications](./scenarios.md#applications-wp-33)).

## Map edits and the values taken from the map (issue #646 items 4 and 5, 2026-10-28)

Built: a unit's area from an earlier outline (Checks with Use, the area
grid, a coded run warning), MAP, rain, land cover and evaporation read over
a redrawn outline (273's stamps, Checks and the Start data list), the rest
of the catchment's area after a boundary edit, a dam inside another unit's
boundary, a gauge moved since it became its node, the A-pan row, and an
editor's and a large boundary's notes in step 4
([maps.md § Checks](./maps.md#checks)). Left:

- [ ] **Divide's area half without an elevation model** (F9). Divide needs
      a DEM (`divide.ts` `no_dem`), so a server without one has no batch
      re-proposal of the units' areas beside "Now:". Not built here: a
      plan without routing is Start's (`planWithoutDem`), and Divide's
      apply and review assume a routed plan (drains-into, gauges, the
      rest's piece). The Checks' **Use** on each unit whose boundary was
      redrawn is the stand-in, one unit at a time. Durable fix: a
      `planWithoutDem` for Divide (the units' boundary areas beside the
      model's, no order), reviewed and applied as a division with every
      drains-into unticked. Trigger: a client dividing without a DEM, or
      more than a handful of units redrawn at once (start-from-map.md § Not
      built).
- [x] **The WR2012 quaternary isn't re-checked after a boundary edit** (F8,
      F14). The reference stores the quaternary's values, not the point or
      feature it was looked up at (it may have been a gauge, or typed), so
      nothing can tell that the moved boundary now lies in another
      quaternary without guessing. Durable fix: record the lookup's point
      and feature with `settings.wr2012.reference` (from QuaternaryProposal),
      and flag it in the Checks when that feature's outline changed or its
      point's quaternary differs. Trigger: the next WR2012 change, or a
      client catchment redrawn across a quaternary line.
      Done (2026-11-24, no migration: settings are JSON): Propose from the
      map saves `reference.lookup` (engine `Wr2012Lookup`: the point, the
      code, the boundary or gauge with its `updatedAt` and area), and the
      Map's Checks flag the reference when that boundary is another outline
      or no longer holds the point, or that gauge moved over 50 m or is
      gone, linking back to the lookup ([maps.md §
      Checks](./maps.md#checks)). A reference without a lookup (typed, or
      saved before) is never flagged. The Checks say the feature changed,
      not which quaternary it lies in now: the re-run lookup says that.
- [ ] **WR2012 uses one quaternary** (F14). A catchment across two
      quaternaries gets the first one's MAR × the area ratio. Durable fix:
      area-weight every quaternary the boundary covers (the quaternary
      layer's polygons are loaded; the reference would become a list with
      shares, an engine and settings change with its own ENGINE_VERSION).
      Trigger: a client catchment that crosses a quaternary line by more
      than ~10 % of its area.
- [ ] **The rest of the catchment beside units' boundaries has no outline**
      (F14), so rain and MAP for each unit can't read it. Durable fix: with a
      DEM, save the outlet's piece less the units' boundaries as the rest's
      parcel on apply (the routed plan has its cells; Start's apply would
      polygonise them as it does a routed unit's piece). Trigger: a rest
      over ~20 % of the catchment in a client model, or the next Start
      change.
- [x] **Changed since is told by area** (F7). A redraw that keeps the area
      to 0.5 m² (a unit feed's mark: 0.001 km²) read as the same outline,
      so a reshaped boundary wasn't flagged. Done: every stamp (MAP from
      the grid, land cover, evaporation, a unit feed's `unit` mark, the
      WR2012 lookup) records the outline's hash (`geo/geomHash.ts`: SHA-256
      of the outline rounded to 1e-7°, rings opened, wound and started
      canonically, holes and parts sorted), the server serves it on every
      polygon feature, and the hashes decide when both sides have one; a
      stamp from before falls back to the area rule (maps.md § Checks).
      The catchment boundary's rain and reference ET feeds' `boundary` mark
      got the hash later (2026-11-24): a rename or a relink of the boundary
      no longer reads as a redraw on the Map's Getting started pill or the
      proposal; a mark from before still goes by the version (maps.md §
      Rain from the boundary).
- [x] **A unit feed's mark stayed stale over the same cells** (F7b). A
      parcel reshaped to exactly the same cells and weights read as nothing
      to do in Rain for each unit, so a mark with an old hash (or none) kept
      the Map's Checks flagging the unit with no way to clear it. Done: the
      proposal offers such a unit as `mark`, and applying it rewrites the
      feed's mark alone (`feeds/fromUnits.ts markStale`; maps.md § Rain for
      each unit). And the progress stays (2026-11-24): `data_feed_stamp`
      reset a feed's progress on any config change, so the next fetch read
      the record again from 1981 over the same cells; it now compares the
      config without its `unit` and `boundary` marks
      (358_feed_mark_keeps_progress), so a mark-only change keeps the
      progress and any stage, and any other config change resets them.

## Planning outputs against the mock-ups (2026-11-03)

The four planning outputs were brought to the operator's mock-ups
([planning-outputs.md §3.8](./design/planning-outputs.md#38-against-the-operators-mock-ups-2026-11-03)).
Two parts of the seasonal outlook's mock-up needed figures the app didn't store:

- [x] **A projected water balance by month** (part 6): built in engine
  1.115.0 (2026-11-06): each member keeps its months, each level their
  medians and 10–90 % ranges, and the briefing draws them (model.md §2.15e,
  ui.md § Seasonal outlook). No migration: a member is stored as JSON.
- [ ] **A derived monthly operating plan** (part 4: a % per month the app
  works out). The outlook tests a plan the WUA types in (R1's `months`
  form) and doesn't derive one, by design (§3.5: the WUA decides). If it is
  wanted, the honest form is a search over monthly plans scored by the same
  planning rule, reported as data; needs the client's decision first
  (plan.md § Decision-support outputs).

