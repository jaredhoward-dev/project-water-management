# Infrastructure

Terraform for the production stack at **https://icwbt.jaredhoward.com** (since
issue #551; the former `water-management.jaredhoward.com` redirects there:
[docs/deployment.md § Moving the site to a new domain](../docs/deployment.md#moving-the-site-to-a-new-domain)).
One root module, flat files, state in the estate bootstrap's S3 bucket. Nothing
here has been applied yet; see [Operator steps](#operator-steps) for the order.

## Architecture

```
browser ──HTTPS──► CloudFront + WAF (us-east-1 ACL)      icwbt.jaredhoward.com (+ redirect_domains)
                    ├─ /*         → CF Function spa_rewrite → S3 (private, OAC)     SPA build
                    │              (another host: 301 to the same path on domain_name)
                    ├─ /reports/* → signed URLs only (key group) → S3 reports (OAC) report PDFs
                    ├─ /packs/*   → signed URLs only (key group) → S3 packs (OAC)   evidence pack PDFs
                    ├─ /tiles/*   → CF Function tiles_range (≤ 2 MiB ranges) → S3 tiles (OAC)  basemap, relief, glyphs
                    └─ /api/*     → CF Function strips /api → Lambda Function URL   Hono API
                                  + X-CloudFront-Shared-Secret                     (nodejs24.x, arm64)
                                                                                      │ VPC, private subnets
                                                          SES API (VPC endpoint) ◄────┤ SendEmail as no-reply@
                                                                                      │ water_app, TLS verify-full
                                   deploy-backend.yml ──invoke──► migrate Lambda ─────┤
                                   load-reference.yml ──invoke──►  │ │ owner creds     ▼
                     S3 reference (private) ◄──GetObject (S3 endpoint)┘ │
                                                   Secrets Manager ◄─┘ (VPC endpoint)  RDS PostgreSQL 17
                                                   (RDS master; runtime secrets)      db.t4g.micro, single-AZ
                                                                                      ▲
   API ──SendMessage (SQS VPC endpoint)──► SQS jobs ──► worker Lambda ────────────────┤ water_app, RLS as
   EventBridge rate(5 minutes) ─────────────────────────► (jobs.tf)                      the job's acting user
                                            └─► jobs-dlq (after 5 receives; alarms)
   worker ──SendMessage (endpoint)──► SQS fetch-requests ──► fetcher Lambda (NO VPC, no DB; feeds.tf)
   worker ◄── SQS ingest-results ◄──SendMessage (public)──────┘   └──HTTPS──► data.chc.ucsb.edu, www.dws.gov.za
   worker ──SendMessage (endpoint)──► SQS render-requests ──► renderer Lambda (container image, Chromium;
   worker ◄── SQS render-results ◄──SendMessage (public)──────┘   NO VPC, no DB; reports.tf)
                                                                  ├──HTTPS──► the site via CloudFront (render session)
                                                                  ├──PutObject──► S3 reports (private, SSE, 7 days) ◄── CloudFront /reports/* (OAC, signed URLs the API mints)
                                                                  └──PutObject──► S3 packs (private, SSE, Object Lock 10 y; packs.tf) ◄── CloudFront /packs/*
                     (each queue: a DLQ after 5 receives; alarms)
   EventBridge daily (rnl, sat; era5l, imerg_late, ecmwf, agera5_et0, power_et0, c3s when on)
                       ──async──► mirror-ingest Lambda (container image, Python, arm64;
                                            NO VPC, no DB; ingest.tf) ──HTTPS──► data.chc.ucsb.edu,
                                            the CDS (era5l, agera5_et0, c3s: the CDS key secret), Earthdata,
                                            ECMWF open data, power.larc.nasa.gov
                                            ├──Put/Get/List/Delete──► S3 mirror (private, versioned, SSE)
                                            └── a failed run ──► mirror-ingest-dlq (alarms)
   worker ──GetObject/ListBucket (S3 endpoint)──► S3 mirror      (Round 2 reads it; issue #604)
```

- **Runtime secrets.** The API, worker and migrate Lambdas each read their own
  Secrets Manager secret once per cold start (through the same endpoint);
  no secret is in any Lambda's environment ([§ Secrets](#secrets-estate-pattern-private-infra-secrets--sops-rds-managed-master)).
- **Single origin.** The browser only calls the site's own domain. `/api/*` is
  proxied by CloudFront to the Lambda Function URL, so the session cookie is
  first-party and CORS never comes into play (the Function URL has no CORS
  block). CloudFront stamps a shared secret header that the app checks, so a
  direct hit on the Function URL gets 403, and the WAF covers the API as well
  as the static site.
- **`/api` prefix.** The `api_strip_prefix` CloudFront Function turns
  `/api/auth/login` into `/auth/login` before it reaches Lambda. The Hono app
  routes are unprefixed, the same as in local dev on `:3001`. **Do not also
  add `basePath('/api')` in the app.** It also sets `X-Viewer-Address` to the
  viewer's IP (overwriting any value sent), the one client address the API
  trusts, and only with the shared secret (the sign-up throttle,
  `backend/src/http/clientAddress.ts`).
- **SPA deep links.** The `spa_rewrite` function serves `/index.html` with a
  200 for any path whose last segment has no file extension
  (`/projects/<id>`). There is deliberately **no** distribution-wide
  `custom_error_response`, because that would also turn the API's own 403/404
  JSON into `index.html`.
- **Missing files are 404, not S3 XML.** A path *with* an extension reaches
  S3 only where the build keeps files (`_app/`, the directories and files in
  `frontend/static`, the HTML the build writes: `STATIC_DIRS` /
  `STATIC_FILES` in `spa_rewrite`). Anything else (`/report.pdf`,
  `/wp-login.php`, a dot segment) gets a small `404` page from the function
  itself, without touching S3. A missing file inside those locations reaches
  S3, and the bucket policy's `s3:ListBucket` for this distribution makes S3
  answer `404` (NoSuchKey) rather than `403` (AccessDenied). That grant can't
  list the bucket through CloudFront: a listing is a GET on the bucket root,
  every path ending in `/` goes to `/index.html`, dot segments are refused,
  and the default behaviour forwards no query string. The private reports
  bucket keeps `GetObject` only, so a missing report stays `403`. A new
  top-level file or directory in `frontend/static`, or a new prerendered
  page (`PRERENDERED`: the landing page once per language, `/welcome` and
  `/welcome/af`, issue #137, so a new language adds its `/welcome/<code>`;
  the pricing page `/welcome/pricing` and `/welcome/pricing/af`, issue #641;
  also `/privacy`, `/terms`, `/methods` and `/data-sources`),
  must be added to those lists:
  `infra/scripts/cloudfront-functions.test.mjs` (`pnpm test:guards`) runs the
  function and fails until it is. `tests/edge.tftest.hcl` pins the policy and
  the behaviours' cache and origin-request policies.
- **Private-only VPC.** Two private subnets with no internet gateway, no NAT
  and no public subnet. They go in the two lowest available **zone IDs**
  (`afs1-az1`, `afs1-az2` in af-south-1), not the first two zone names: names
  are shuffled per account and the list's order isn't a contract, while a
  zone ID is the same physical zone everywhere. Opt-in zones (Local,
  Wavelength) are excluded (`network.tf`, `tests/edge.tftest.hcl`). Nothing needs the internet, and Lambda log delivery
  doesn't go through the function's ENI. The VPC reaches exactly four AWS
  APIs, each through its own interface endpoint and security group: **SES**
  (`SendEmail` from the API and the worker, which sends report and alert
  emails, and `DeleteSuppressedDestination` from the API only; its endpoint
  policy names only those two roles, those actions and a send as
  no-reply@; `ses.tf`, the worker's rules in `reports.tf`), **Secrets Manager**
  (the migrate Lambda's RDS master secret, and the API, worker and migrate
  Lambdas' runtime secrets; its endpoint policy lets each role read only its
  own secrets; `network.tf`, `secrets.tf`), **SQS** (from the API and the worker; its
  endpoint policy, `jobs.tf`, allows `SendMessage` only, from those two roles
  to three queues: the API to `jobs`, the worker to `fetch-requests` and
  `render-requests`. Every queue a Lambda consumes is read by an event
  source mapping, whose pollers run in the Lambda service, not through the
  endpoint) and **S3** (the worker's check of a pack PDF, the API's put of a
  pack bundle, the delineation DEM and dam-trace reads, the migrate Lambda's
  reference loads; its endpoint policy allows only those; `packs.tf`,
  `pack_bundles.tf`, `map_data.tf`). Each endpoint's ENIs sit in
  `<service>_endpoint_az_count` subnets, 1 by default (2 on the full tier,
  [docs/deployment-tiers.md](../docs/deployment-tiers.md)). Security groups only ever reference
  other security groups, never a CIDR: RDS takes 5432 from the API, migrate
  and worker Lambda groups and nothing else, each endpoint takes 443 from
  the Lambdas that use it, and none of RDS or the endpoints has egress. A
  security group's description can't change in place (AWS replaces the
  group, which can stall an apply for 20+ minutes while Lambda ENIs let go),
  so the network test pins each one verbatim. If a future feature needs
  egress, add the matching VPC endpoint for an AWS service. Genuinely
  external hosts are reached by a Lambda **outside** the VPC with no
  database access, as the data feeds' fetcher (`feeds.tf`) and the report
  renderer (`reports.tf`) do, rather than a NAT (~$33/month).
- **Email (SES).** Domain identity for the site hostname with Easy DKIM
  (2048-bit), custom MAIL FROM `mail.<domain>` (MX + SPF), DMARC at `p=none`,
  and a configuration set that requires TLS to the receiving server, puts
  bounces and complaints on the suppression list, and publishes per-event
  counts to CloudWatch. The API role may call `ses:SendEmail` on that identity
  and configuration set only, and only with `From = no-reply@<domain>`.
  Leaving the SES sandbox is a manual step ([Operator steps](#operator-steps)).
- **Five Lambdas.** `water-management-backend` is the API. It connects as the
  RLS-bound `water_app` role, with memory 1024 MB, a 30 s timeout, reserved
  concurrency 25 and a pool of 2 connections (§ Connections). `water-management-migrate` (`backend/src/lambda-migrate.ts`)
  reads the owner credentials at run time, creates or re-passwords
  `water_app`, and applies `backend/migrations/*.sql`; `load-reference.yml`
  invokes it for a reference dataset load too. It has `migrate_memory_mb`
  (3008 MB, the least the variable accepts), a 900 s timeout, reserved
  concurrency 1 and no URL. `water-management-worker`
  (`backend/src/lambda-worker.ts`, `jobs.tf`) runs the background job queue
  as `water_app`: 1024 MB, 300 s, reserved concurrency
  `worker_reserved_concurrency` (8: the sum of its four SQS triggers'
  `maximum_concurrency`, 4 × 2, or throttled messages burn receive counts into
  the DLQs), triggered by the SQS `jobs`, `ingest-results`, `render-results`
  and `mail-events` queues (partial batch failures reported, so one bad record
  is retried alone) and an EventBridge tick every 5 minutes (never retried,
  by EventBridge or Lambda's async queue, and dropped after 300 s: the next
  tick recovers)
  ([docs/deployment.md § Background jobs](../docs/deployment.md#background-jobs)).
  `water-management-fetcher` (`backend/src/lambda-fetcher.ts`, `feeds.tf`)
  downloads the data feeds' sources: no VPC, no database URL or secret, 512
  MB, 900 s, reserved concurrency `fetcher_reserved_concurrency` (2), its role
  limited to receiving `fetch-requests` (a FIFO queue, one message group per
  source host, so CHC sees one fetch at a time) and sending `ingest-results`,
  its user agent naming `feeds_contact`
  ([docs/deployment.md § Data feeds](../docs/deployment.md#data-feeds)).
  `water-management-renderer` (`backend/src/lambda-renderer.ts`,
  `reports.tf`) prints report PDFs: a **container image**
  (`backend/renderer.Dockerfile`, Playwright's Chromium) in its own ECR
  repository, no VPC, no database or secret, 2048 MB, 120 s, reserved
  concurrency `renderer_reserved_concurrency` (2), its role limited to
  receiving `render-requests`, sending `render-results` and putting objects
  under `reports/` in the reports bucket and, for an issued evidence pack,
  under `packs/` in the packs bucket (`packs.tf`). It is created only once its first
  image is pushed (`renderer_image_tag`;
  [docs/deployment.md § Reports](../docs/deployment.md#reports)).
  `water-management-mirror-ingest` (`ingest/lambda_handler.py`, `ingest.tf`,
  issue #604) copies CHC's CHIRPS finals into the private mirror bucket on a
  daily schedule (and, when their variables turn them on, ERA5-Land, IMERG
  Late, ECMWF, AgERA5 reference ET and NASA POWER: `era5land.tf`,
  `imerg.tf`, `ecmwf.tf`, `agera5.tf`): a Python 3.14 **container image** (`ingest/Dockerfile`,
  arm64) in its own ECR repository, no VPC, no database, reading only the
  CDS key and the Earthdata token secrets (`GetSecretValue`, at run time), 3 GB, 2
  GB of `/tmp`, 900 s, reserved concurrency `ingest_reserved_concurrency`
  (2), its role limited to the mirror bucket, its DLQ and the
  `water-management/Mirror` metric namespace. Created only once its first
  image is pushed (`ingest_image_tag`;
  [docs/deployment.md § The data mirror](../docs/deployment.md#the-data-mirror)).
  The renderer's image is pinned by content: its Playwright base by tag *and* digest
  (`mcr.microsoft.com/playwright:v<version>-noble@sha256:…`, both `FROM`
  lines), its npm packages (playwright-core, aws-lambda-ric) by
  `backend/renderer-deps/package-lock.json`, installed with `npm ci`, and
  its build stage's apt packages by exact version from one Ubuntu archive
  snapshot (`APT_SNAPSHOT`). Nothing moves that snapshot by itself, so
  `pnpm gen:renderer-apt` moves it and the versions together (each read
  from the digest-pinned base with `apt-cache --snapshot`), on every
  Dependabot `docker` PR and whenever the weekly
  `renderer-apt-snapshot.yml` check opens its issue (snapshot over 90 days
  old; `pnpm check:apt-snapshot` locally).
  Dependabot's `docker` entry for `/backend` opens the tag-and-digest PR;
  neither it nor the `/backend/renderer-deps` npm entry is ever
  auto-merged (`pnpm check:workflows` keeps both out of auto-merge). Moving
  Playwright moves every pin at once: the Dockerfile tag and digest
  (`docker buildx imagetools inspect mcr.microsoft.com/playwright:v<version>-noble`),
  playwright-core in `backend/renderer-deps/package.json` (then
  `npm install --package-lock-only` there) and `backend/package.json`, and
  e2e's `@playwright/test`. `pnpm check:pins` fails until they agree, and
  `pnpm check:renderer-image` builds and smoke-tests the result.
  Its egress is open: its Chromium is confined to the site's origin by the
  app (Playwright routing plus Chromium's own resolver, proxy and WebRTC
  flags; [docs/security.md § Render tokens](../docs/security.md#render-tokens)),
  not by the network. An egress allowlist would make that hold even against
  a browser bug, at a price, so it is a tradeoff, not a change: put the
  renderer in the VPC (SQS already has an endpoint; an S3 gateway endpoint
  is free) and send its traffic through either AWS Network Firewall with a
  domain allowlist (about $0.40/hour per AZ endpoint, ~$290/month for one
  AZ at us-east-1 list price and more in af-south-1, plus a NAT at
  ~$33/month and per-GB processing), or a Squid allowlist proxy on a
  t4g.nano with an Elastic IP (~$7–10/month, but a public subnet, an
  internet gateway and an instance to patch, which the VPC deliberately
  has none of).
- **The AI assistant** (`assistant.tf`, issues #610 and #965; [docs/deployment.md §
  The assistant](../docs/deployment.md#the-assistant)), off by default
  (`assistant_enabled`). On: `water-management-assistant`
  (`backend/src/lambda-assistant.ts`), the API's app serving only the
  assistant's paths (every other one a 404), in the private subnets with its
  own security group (Postgres, the Secrets Manager and Lambda endpoints
  only), 1024 MB, `assistant_timeout_seconds` (120 s), reserved concurrency
  `assistant_reserved_concurrency` (2) × a pool of 1 connection (§
  Connections), its own runtime secret (the session key, its connection,
  the CloudFront header), a Function URL in `RESPONSE_STREAM` mode behind
  CloudFront's `/api/projects/*/assistant/*` behaviour (before `/api/*`,
  the same shared-secret header, a 60 s origin read timeout against a 15 s
  keepalive). The model is the Anthropic API, called by **the model proxy**
  `water-management-assistant-model` (`backend/src/lambda-model.ts`,
  `model.zip`), a Lambda **outside the VPC** (no `vpc_config`, like the
  fetcher) because the private subnets have no route to the internet and a
  NAT is ruled out. The proxy has no database and its own role: its log
  group and its own runtime secret (`water-management/runtime/model`,
  holding only `ANTHROPIC_API_KEY` from sops `anthropic_api_key`), nothing
  else; 256 MB, a 150 s timeout (the SDK's 120 s plus margin), and the
  assistant's reserved concurrency. Its environment is
  `ASSISTANT_PROVIDER=anthropic`, `ASSISTANT_MODEL` (`assistant_model_id`,
  a bare id, default `claude-sonnet-5-5`: a request carries no model, so the
  proxy's is the only one called), `ASSISTANT_MAX_OUTPUT_TOKENS` and its
  secret's ARN and version; never the key. The assistant (with
  `ASSISTANT_PROVIDER=anthropic` and `ASSISTANT_MODEL_FUNCTION` = the proxy's
  name) holds the account's only path to the model: `lambda:InvokeFunction`
  on the proxy's unqualified ARN (InvokeWithResponseStream is authorized as
  that action: the Lambda API reference and the Service Authorization
  Reference say so, and there is no separate action), reached through a
  `lambda` interface endpoint (private DNS, `lambda_endpoint_az_count`) whose
  security group admits only the assistant's and whose policy admits only
  the assistant's role, InvokeFunction, on the proxy alone. No Bedrock
  permission or endpoint is left anywhere (`tests/guardrails_network`
  refuses one). The API carries `ASSISTANT_PROVIDER` (`off` while disabled)
  and the same `ASSISTANT_*` limits for the status it answers, but not the
  proxy's name. Alarms: the assistant's errors and throttles and the
  proxy's errors and throttles (essential), p95 duration (full), failed
  charges, failed model calls (named by Anthropic's error types) and the
  hourly token sum, and the origin-secret filter on its log group. **No AWS
  budget watches the model spend**: Anthropic bills it, not AWS. Its
  backstop is the Anthropic workspace's monthly spend limit, which the
  operator sets to `assistant_budget_monthly_usd` (USD 100: issue #641's $30
  Free pool + $15 a paid seat + a margin), which also derives the
  deployment-wide token cap. The Free dollar caps
  (`assistant_free_usd_per_day` $0.30, `assistant_free_messages_per_day` 20,
  `assistant_free_pool_usd_per_month` $30, the code's defaults) are set on
  the assistant only, which begins every turn; the plan refuses a pool
  larger than `assistant_budget_monthly_usd` or than the deployment-wide
  token cap is worth at the input price, and the assistant's production
  check requires all three (`backend/src/config/production.ts`).
  **Turning it on** (operator, in order; [docs/deployment.md § The
  assistant](../docs/deployment.md#the-assistant) has the rest):
  1. In the Anthropic Console (platform.claude.com), in the owner's
     organization, open the project's own workspace (`icwbt`), set its
     monthly spend limit to `assistant_budget_monthly_usd` (USD 100 on the
     defaults; the organization's own limit caps it too), and create an API
     key in that workspace, on a service account, not a person. The key is shown
     once: put it straight into the sops file, never a terminal or a note.
  2. Add `anthropic_api_key` to `prod.sops.yaml` (`prod.sops.yaml.example`
     shows the line). It may sit there while the assistant is off (unused;
     the plan refuses only the switch without the key). The sops edit
     rewrites the runtime secrets (`tf.sh` takes `runtime_secret_version`
     from the file's `sops.lastmodified`); nothing to bump by hand.
     **Release `backend@…` with this code before the apply:** the API it
     replaces refuses `ASSISTANT_PROVIDER=anthropic` at start.
     Then set `assistant_enabled = true` and `assistant_budget_monthly_usd`
     to the workspace's spend limit in `prod.tfvars.sops`, and raise
     `budget_monthly_usd` for the assistant's fixed AWS cost (§ Cost has
     the figure and the suggested budget).
  3. Check the Lambda quota covers the assistant's 2 and the proxy's 2
     (step 3; `scripts/preapply-check.sh` counts both), then plan and apply
     through `scripts/tf.sh`.
  4. Re-run the templates repo's `export-tf-vars.sh infra/` so the
     repository variables `ASSISTANT_FUNCTION_NAME` and
     `ASSISTANT_MODEL_FUNCTION_NAME` exist (from the outputs of the same
     names), then deploy `backend@…` again: the deploy updates the proxy, then
     the assistant (each step tries its conventional name when its variable
     is unset, and skips with a notice while the function doesn't exist).
  5. Run `scripts/postapply-check.sh`: `assistant-config` (the assistant
     calls the model through the proxy) and `assistant-model` (the proxy is
     outside the VPC, with exactly its five environment names and no key)
     must pass. The workspace's spend limit is not an AWS setting, so no
     script can check it: confirm it in the Console.
  Rotating the key: create a new one in the workspace, replace
  `anthropic_api_key` in sops, apply through `tf.sh` (the proxy cold-starts
  onto it), then revoke the old key in the Console.
- **TLS to RDS** is `sslmode=verify-full` (chain + hostname). Both zips carry
  `infra/certs/rds-global-bundle.pem` (the public AWS RDS CA bundle from
  `https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem`), and
  `NODE_EXTRA_CA_CERTS` points Node at it (the worker's zip too). `rds.force_ssl = 1` in the
  parameter group.
- **Idle-in-transaction timeout:** `idle_in_transaction_session_timeout` in
  the parameter group ends a session left idle inside an open transaction
  (it holds its locks and a connection) after 5 minutes past the longest
  timeout of any database Lambda: the migrate Lambda's 900 s, so 20 minutes
  (`local.db_idle_in_transaction_timeout_ms`, `rds.tf`). Only the gap
  between two statements counts, and a Lambda's transaction ends with its
  invocation, so no legitimate transaction (a 60-farm run, a migration, a
  reference load) can reach it; RDS's own default is 24 hours. Dynamic: no
  reboot. Set cluster-wide rather than `ALTER ROLE water_app`, so the schema
  owner's sessions (migrations, reference loads, an operator's psql) are
  covered too and local dev keeps Postgres's default (off). A backend still
  holding such a connection gets FATAL `25P03` on its next query and answers
  an ordinary 500: `db/tx.ts` listens for the checked-out client's `error`,
  which otherwise ends the Node process (`db/tx.db.test.ts`).

## Files

| File | What |
| --- | --- |
| `main.tf` | Versions, S3 backend (partial), providers (`aws`, `aws.us_east_1`), tags |
| `variables.tf` | Inputs. Required in the tfvars: `aws_region`, `route53_zone_id`, `redirect_domains` (former hostnames → their zones, `{}` for none), `github_repo`, `budget_alert_email`, `feeds_contact`, `report_download_public_keys` and `report_download_signing_key`; the five sops secrets (`auth_jwt_secret`, `db_app_password`, `alerts_token_secret`, `cloudfront_private_key`, `app_encryption_key`) are required too, but come from `tf.sh` as ephemeral variables, never a tfvars file |
| `assistant.tf` | The AI assistant (issues #610, #965), all behind `assistant_enabled`: its Lambda, role, log group, security group, Function URL (`RESPONSE_STREAM`), its invoke grant on the model proxy, the model proxy Lambda outside the VPC with its own role and log group, the `lambda` interface endpoint, its security group and endpoint policy, and the rules to Postgres and the Secrets Manager endpoint; its CloudFront origin and behaviour are in `s3_cloudfront.tf`, its alarms in `alarms.tf`, both runtime secrets in `secrets.tf` |
| `secrets.tf` | The API, worker, migrate (and, when enabled, the assistant's and its model proxy's, and the fetcher's with station API feeds) Lambdas' runtime secrets in Secrets Manager, written write-only from the sops-fed ephemeral variables (`variables.tf`), each role's read of its own |
| `scripts/tf.sh` | Runs Terraform under `sops exec-env` with `../../infra-secrets/water-management/prod.sops.yaml` (override with `WM_SECRETS_FILE`), each key as `TF_VAR_<key>`; every plan, apply and import goes through it. A `-var-file` ending in `.sops` (`prod.tfvars.sops`) is decrypted to a private temporary copy for the run (`sops-var-file.sh`, shared with the check scripts). Tested against a fake `sops` + `terraform` (`tf.test.mjs`, `tf-stubs/`; `pnpm test:guards`) |
| `network.tf` | VPC, 2 private subnets, the API, migrate and RDS security groups, the Secrets Manager endpoint (`secretsmanager_endpoint_az_count`) and its security group (migrate's RDS master secret, and each Lambda's runtime secret) |
| `kms.tf` | The database's customer-managed KMS key (`rds_customer_managed_key`, on by default): yearly rotation, 30-day deletion window, `prevent_destroy`, an RDS-only key policy, `alias/water-management-rds`, and its alarm: an EventBridge rule on CloudTrail's `DisableKey` / `ScheduleKeyDeletion` / `PutKeyPolicy` / `RevokeGrant` for the key (by key ID or ARN) to the regional alerts topic (free; needs a CloudTrail trail, step 7a) |
| `rds.tf` | Subnet group, parameter group (`name_prefix` + `create_before_destroy`, so a major upgrade can replace it; the steps are in the file), log group, the DB instance (`prevent_destroy`, a random final-snapshot suffix), the RDS event subscription to the alerts topic |
| `lambda.tf` | IAM roles, log groups, API Lambda + Function URL (invoke mode `RESPONSE_STREAM`, docs/deployment.md § Response streaming) + permissions, migrate Lambda. The API's `BILLING_PROVIDER` is `manual` (no webhooks, issue #641); switching to `stripe` waits on the `billing_webhook_secret` operator step in docs/deployment.md |
| `jobs.tf` | Background jobs: SQS `jobs` queue + DLQ, worker Lambda + role + security group, its SQS event source and 5-minute EventBridge tick, the SQS interface endpoint and its security group (policy: `SendMessage` only, two roles, three queues), the API's send-only policy, and the DLQ / worker-errors / worker-throttles / worker-heartbeat / tick-failed / backlog / dead-job alarms |
| `feeds.tf` | Data feeds: SQS `fetch-requests` / `ingest-results` + DLQs, the fetcher Lambda outside the VPC (role: those two queues only), its event source, the worker's feed-queue policy and `ingest-results` event source, and the two DLQ-depth and fetcher-errors alarms. The daily ingest (issue #604 R2-B): a daily EventBridge rule sending `{"mode":"daily-ingest"}` to the fetcher, its invoke permission and the fetcher's mirror-bucket write, all off until `daily_ingest_enabled`; the fetcher's async invoke config (no retries). The cutover (issue #604 R3-C): `local.per_feed_fetching` is false once `chirps_source = "mirror"` and `dws_source = "store"`, and then the two queues, their DLQs, both SQS triggers, both roles' queue policies, the queues' alarms, `feed-fetch-failed` and the worker's `FEED_FETCHER` are not created (`moved` blocks map the old state to instance `[0]`; `tests/cutover.tftest.hcl`; docs/deployment.md § The cutover). Station API feeds (issue #784): `station_api_feeds` keeps per-feed fetching on after the cutover, gives the fetcher its runtime secret (`secrets.tf`), `STATION_API_FEEDS` and the sealing public key, and gives station fetches their own FIFO queue, DLQ, alarms and fetcher trigger (`maximum_concurrency` 2) with the fetcher's reserved concurrency raised by that 2, so they never take CHC's and DWS's slots (`tests/cutover.tftest.hcl`; docs/deployment.md § Station API feeds) |
| `egress.tf`, `modules/fixed-egress/` | The fixed egress (`fixed_egress_enabled`, default off, on in production; [deployment.md § Fixed egress](../docs/deployment.md#fixed-egress)): a separate VPC, never peered, with a public subnet holding a NAT instance (Amazon Linux 2023 arm64, `fixed_egress_instance_type`, source/destination checking off on the instance, IMDSv2 only, no key pair or instance profile, a temporary public IP for first boot `nat-user-data.sh`) with the Elastic IP associated, two private subnets routed through it for the fetcher's and mirror-ingest's ENIs, an S3 gateway endpoint, HTTPS-only security groups, and EC2 recover/reboot alarms; the two Lambdas' `vpc_config` and their roles' ENI policy (`iam.tf`) follow the flag; output `fixed_egress_ip` is the address to give CHC. Tests: `tests/egress.tftest.hcl` |
| `egress.tf`, `modules/stripe-egress/` | The Stripe egress (`stripe_egress_enabled`, default off, needed with `billing_provider = "stripe"`; [deployment.md § Stripe egress](../docs/deployment.md#stripe-egress)): in the private VPC, an internet gateway, a public subnet with a managed NAT gateway and its Elastic IP, and two subnets of the API's own routed through it; the API Lambda's `vpc_config` moves there and adds an HTTPS-out security group beside its own. RDS, the worker, migrate and the endpoints keep `network.tf`'s route-less subnets. Tests: `tests/egress.tftest.hcl` |
| `reports.tf` | Server-side reports: the private reports bucket (SSE, TLS only, 7-day lifecycle), the renderer's ECR repository (immutable, scanned) and Lambda (container image, outside the VPC, created once `renderer_image_tag` is set), SQS `render-requests` / `render-results` + DLQs, the worker's render-queue and SES policies, downloads through CloudFront (the trusted public keys from `report_download_public_keys` and their key group, the reports OAC, the origin request policy that forwards only the file name, and the bucket policy that lets only this distribution read `reports/`; the `/reports/*` behaviour itself is in `s3_cloudfront.tf`), and the DLQ / renderer-errors / renderer-duration alarms |
| `agera5.tf` | Daily reference evaporation (issue #604 R5-E, `ingest/agera5.py`, `ingest/nasapower.py`): with `agera5_enabled` and `ingest_image_tag`, a daily EventBridge rule sending `{"product":"agera5_et0","mode":"monthly"}` (AgERA5 from the CDS, with ERA5-Land's CDS key: no new secret) and its freshness alarm (`mirror-lag-agera5-et0`, over `agera5_lag_alarm_days`, default 50); with `power_et0_enabled`, a daily rule sending `{"product":"power_et0","mode":"recent","days":30}` (NASA POWER's daily weather, no key) and its alarm (`mirror-lag-power-et0`, over `power_et0_lag_alarm_days`, default 10). Both alarms breach on missing data; both off by default. Tests: `tests/agera5.tftest.hcl` |
| `c3s.tf` | C3S seasonal forecasts and hindcasts (issue #620 step 5, `ingest/c3s_seasonal.py`, [deployment.md § C3S seasonal forecasts](../docs/deployment.md#c3s-seasonal-forecasts)): with `c3s_enabled` (variables.tf, default false) and `ingest_image_tag`, a daily EventBridge rule at 14:20 UTC (the first run after the 6th's and 10th's 12 UTC releases; clear of ECMWF's and IMERG's runs) sending `{"product":"c3s","mode":"monthly"}` to the mirror-ingest function, never retried, with ERA5-Land's CDS key (no new secret), and the essential-tier freshness alarm `mirror-lag-c3s` (`MirrorLagDays{Product=c3s}`: days since the newest init every system is held for, over `c3s_lag_alarm_days`, default 45; breaching on missing data). The hindcast backfill is invoked by hand. Tests: `tests/c3s.tftest.hcl` |
| `imerg.tf` | IMERG Late for the recent days (issue #604 R4-D, `ingest/imerg.py`): the Earthdata secret (created with no value; the operator puts in the login as JSON, from which the job gets its own token (`ingest/earthdata.py`), or a bare token: docs/deployment.md § IMERG Late), the ingest role's `GetSecretValue` on it alone (the job never writes it back), its ARN in the ingest Lambda's `EARTHDATA_TOKEN_SECRET_ARN`, and, with `imerg_enabled` and `ingest_image_tag`, a 4-times-a-day EventBridge rule sending `{"product":"imerg_late","mode":"recent"}` plus its freshness alarm (`mirror-lag-imerg-late`, `MirrorLagDays{Product=imerg_late}` over `imerg_lag_alarm_days`, breaching on missing data) and its token alarm (`earthdata-token-expiring`, `EarthdataTokenDaysLeft{Product=imerg_late}` under 10, essential tier, not breaching on missing data) |
| `ingest.tf` | The data mirror (issue #604): the private mirror bucket (SSE-S3, TLS only, ACLs off, versioned, old versions kept 30 days, incomplete uploads aborted after a day), the ingest job's ECR repository (immutable, scanned) and Lambda (Python container image, arm64, outside the VPC, created once `ingest_image_tag` is set; role: the mirror bucket, its DLQ and the `water-management/Mirror` metric namespace only), its async-invoke DLQ, the daily EventBridge rules per product (disabled until the tag is set), the worker's read of the mirror (the matching S3 endpoint statement is in `packs.tf`), and the freshness (`MirrorLagDays` over `ingest_lag_alarm_days`, 60–3650, default 75, breaching on missing data; the API Lambda gets the same number as `COPY_FINAL_LAG_DAYS`, lambda.tf, so the Data feeds panel marks the copy late when this alarms: `tests/ingest.tftest.hcl` asserts they agree), errors and DLQ alarms; the preliminary copy's freshness alarm (`mirror-lag-prelim`, on with `daily_ingest_enabled`) |
| `ingest_backfill.tf` | The data mirror's one-off backfill (issue #604 R2-B): a Standard Step Functions state machine, started by the operator with `ingest/backfill_plan.py`'s month list, that invokes the ingest Lambda one month at a time (MaxConcurrency 1: a finals chunk holds a year) with a wait of `ingest_backfill_wait_seconds` after each, never retrying the function's own errors (a 403 stops it); its role may invoke that function only. Created once `ingest_image_tag` is set |
| `dam_observations.tf` | Dam observations (issue #604 R5, [deployment.md § Dam observations](../docs/deployment.md#dam-observations)), all off until `dam_observations_enabled`: the `dams-weekly` EventBridge rule (hourly at :20, `{"mode":"dams-weekly"}` to the fetcher, never retried; the WOfS backfill's pace, each key keeping its own weekly or daily cadence), its target and invoke permission; the fetcher's get and put on `dams/` in the mirror bucket (`dams-handover`) and the worker's put of `dams/wanted.json` (`dams-wanted-list`; the matching S3 endpoint statement is in `packs.tf`); the gate (`terraform_data.dam_observations_gate`, a precondition that fails the plan unless the worker's environment has `DAM_OBSERVATIONS = "on"`, set in `jobs.tf`); and the alarms, essential tier, missing data breaching: each source's `DamPassCompleted` heartbeat (`dam-pass-waterbodies`, `dam-pass-wofs`) and WOfS's `DamObservationAgeDays` recency (`dam-recency-wofs`, `dam_wofs_recency_alarm_days`), and Waterbodies' (`dam-recency-waterbodies`, `dam_waterbodies_recency_alarm_days`, the one whose missing data doesn't breach: a region with no matched dam publishes none). Tests: `tests/dam_observations.tftest.hcl` |
| `climate_indices.tf` | The climate indices copy (issue #620, [deployment.md § Climate indices](../docs/deployment.md#climate-indices)), all off until `climate_indices_enabled`: the `indices-ingest` EventBridge rule (daily at 05:50 UTC, `{"mode":"daily-ingest","pass":"indices"}` to the fetcher, never retried), its target and invoke permission; the fetcher's get and put on `indices/` in the mirror bucket (`climate-indices`; the worker reads it through `worker_mirror`); and the essential-tier freshness alarm `mirror-lag-indices` (`MirrorLagDays{Product=indices}` ≥ 75 days, breaching on missing data). Tests: `tests/ingest.tftest.hcl` |
| `packs.tf` | Issued evidence packs' PDFs (119_pack_render): the private packs bucket (versioned, Object Lock default retention GOVERNANCE for `pack_retention_days`, 10 years by default, no lifecycle; SSE-S3, TLS only), its bucket policy (only this distribution reads `packs/`), the renderer's PutObject under `packs/` and nothing else, the worker's GetObject (HEAD only) on `packs/` through an S3 interface endpoint (`s3_endpoint_az_count`) whose policy allows only that and the four reads and writes the API and migrate make through it (a pack bundle's put, the delineation DEM, the dam-trace water raster, a reference file), and the packs OAC; the `/packs/*` behaviour is in `s3_cloudfront.tf`, signed with the report-download key group |
| `ses.tf` | SES configuration set, domain identity + DKIM/MAIL FROM/DMARC records, the API role's `ses:SendEmail` policy, SES API VPC endpoint and its endpoint policy; the bounce/complaint chain to the app (event destination → SNS `ses-events` → SQS `mail-events` + DLQ + alarm → the worker; the API role's `ses:DeleteSuppressedDestination` for turning mail back on) |
| `s3_cloudfront.tf` | Frontend bucket, ACM cert (us-east-1), CF Functions (`spa_rewrite`, `api_strip_prefix`, `tiles_range`), distribution (incl. the `/tiles/*` behaviour), A/AAAA records |
| `map_data.tf` | The catchment map's data ([deployment.md § The Map tab](../docs/deployment.md#the-map-tab)): the tiles bucket (SSE-S3, TLS only, ACLs off, versioned with old versions kept 14 days, broken uploads aborted after 7 days; only this distribution reads `tiles/`) and its OAC; the API's and the worker's read of `tiles/terrain.pmtiles` for delineation (`api_dem`, `worker_dem`, only with `delineation_dem`; the worker then has at least 2 048 MB, jobs.tf) and of `tiles/water.pmtiles` for tracing a dam (`api_water`, only with `dam_trace_water`); the private reference bucket (versioned, old versions kept a year; no grant in its policy) and the migrate role's read of `reference/*`; the migrate Lambda's path to the S3 endpoint |
| `security_headers.tf` | Response-headers policies (site + API): CSP, HSTS, nosniff, framing, Referrer-, Permissions- and Cross-Origin-Opener-Policy |
| `waf.tf` | Web ACL with 5 per-IP rate rules (`/api/auth/*`: 100/5 min; the elevation-model routes under `/api/projects/<id>/map/`: `waf_dem_rate_limit_per_ip`; `/api/*`: `waf_rate_limit_per_ip`; `/tiles/*`, the egress bound: `waf_tiles_rate_limit_per_ip`; every path, the static site's backstop: `waf_site_rate_limit_per_ip`) and the sign-in CAPTCHA rule (`POST /api/auth/login`: a puzzle past `waf_signin_captcha_per_5min`), plus its CAPTCHA API key |
| `alarms.tf` | SNS topics (regional + us-east-1, each publish-only for this account's services), monthly + daily budgets and Cost Anomaly Detection (to the us-east-1 topic), Lambda/RDS/SES alarms, the us-east-1 CloudFront 5xx, CloudFront request-flood, CloudFront egress (`cloudfront-bytes`) and WAF blocked-requests alarms, the backend's `self_check_failed`, `mail_send_failed` and `run_stamp_drift` log metric filters (API and worker log groups) and `unhandled_error`, `client_error` (a page crash the browser reported), `login_failed` and, with `billing_provider = "stripe"`, `billing_orphan_failed` (the webhook couldn't cancel or refund an orphaned subscription) filters (API log group) + their alarms |
| `iam.tf` | Every Lambda role's logs policy (create streams and put events in its own log group only; no `logs:CreateLogGroup`, no AWS-managed policy) and the API, worker and migrate roles' VPC ENI policy (AWS's six EC2 actions, denied to the function's own code), plus the fetcher's and mirror-ingest's with `fixed_egress_enabled` |
| `oidc.tf` | Looks up the bootstrap deploy role (and fails the plan if its trust policy isn't pinned to `environment:production`), attaches the per-resource deploy policy |
| `outputs.tf` | Values pushed to GitHub by `export-tf-vars.sh`, and the `db_*` names `restore-db.sh` reads |
| `scripts/package-lambdas.sh` | Builds + zips the API, migrate, worker, fetcher, assistant and model proxy Lambdas and bundles the renderer's code for its image, all minified with names kept, source maps to `backend/dist/sourcemaps/` and not shipped (and, from esbuild's metafile, refuses a bundle that carries dotenv, an API/worker/fetcher bundle that carries playwright-core or imports it other than by a lazy `import()`, or a fetcher/renderer bundle that carries `pg`) (used by `deploy-backend.yml`; CI's `test` job runs it on every commit; [deployment.md § Lambda bundles](../docs/deployment.md#lambda-bundles)) |
| `scripts/check-csp.mjs` | Refuses a frontend build whose inline scripts aren't all hashed in SvelteKit's meta CSP (used by `deploy-frontend.yml`) |
| `scripts/restore-db.sh` | Point-in-time or snapshot restore into this stack's network and parameter group, identifier swap and Terraform state move; dry run by default ([deployment.md § Restoring the database](../docs/deployment.md#restoring-the-database)). Tested against a fake `aws` + `terraform` + `sops` (`restore-db.test.mjs`, `restore-db-stubs/`; `pnpm test:guards`) |
| `scripts/preapply-check.sh` | Read-only checks before the first apply (Operator steps 7a): the Lambda concurrency quota covers every `*_reserved_concurrency` (defaults, overridden by `--var-file`), plus the assistant's model proxy's `assistant_reserved_concurrency` again, plus the fetcher's station trigger 2 when `station_api_feeds = true`, + 10, the state bucket and sops key are in us-east-1, the SES endpoint service and the RDS instance class for the pinned PostgreSQL major exist, and a logging CloudTrail trail (this account's or the Organization's) records KMS write management events in the region (the database key alarm's source). PASS/FAIL per check, exit 1 on any FAIL. Tested against a fake `aws` (`preapply-check.test.mjs`, `check-stubs/`; `pnpm test:guards`). With `--plan <saved plan>` (every plan, Operator steps 8) it runs only `plan-env`, `scripts/plan-env-check.mjs`: each Lambda environment the plan changes against the live backend release's production check (issue #975; tested on synthetic plan JSON, `plan-env-check.test.mjs`) |
| `scripts/postapply-check.sh` | Read-only checks after an apply (Operator steps 8, 10a, 10c): both alert topics' email subscriptions confirmed, the RDS event subscription active (`--rds-event-test`: its events reached the topic), SES production access (WARN), the ECR policy's single statement, the site's 404s and no bucket listing, the Function URL's 403 without the shared secret. Tested against a fake `aws` + `curl` (`postapply-check.test.mjs`, `check-stubs/`; `pnpm test:guards`) `--redirect-from <host>` (each former hostname in `redirect_domains`, issue #551) also checks that its pages 301 to the site and its `/api/health` still answers. With the assistant's Lambda present: it calls the model through the proxy (`ASSISTANT_PROVIDER=anthropic`, `ASSISTANT_MODEL_FUNCTION`), and the proxy exists outside any VPC with exactly its five environment names, the assistant's model and no key (names only, never values) |
| `certs/rds-global-bundle.pem` | RDS CA bundle shipped in every zip |
| `prod.sops.yaml.example` | The key list for the private secrets file |
| `tests/iam.tftest.hcl` | Plan-only IAM tests (issue #126): each role's own log group, the ENI policy, the SQS endpoint's send-only policy, the ECR repository policy and the renderer's pull grant, the deploy policy's reads, the migrate role, the Secrets Manager endpoint and the alert topics' policies |
| `tests/guardrails_*.tftest.hcl` | Plan-only `terraform test` against mocked providers (116 runs in six files, split so they run in parallel, each with the same copied mocks, overrides and variables, which `scripts/guardrails-preamble.test.mjs` keeps identical; see [Validating locally](#validating-locally)): `guardrails_baseline` (the production baseline, redirect domains, runtime secrets, billing switches; 27 runs), `guardrails_edge` (WAF, S3, TLS, headers + CSP, SES, alarms and budgets, among them `full_tier`, the full tier's tfvars; 25), `guardrails_jobs` (background jobs, SES bounces, data feeds, the deploy role's trust pin; 13), `guardrails_reports` (reports, report downloads, evidence packs; 4), `guardrails_map` (the map's data, the download key rotation, the renderer image, mail failures and log privacy; 16), `guardrails_network` (Lambda concurrency caps, WAF rate rules, the sign-in CAPTCHA, the private-only network; 31) |
| `tests/shard-weights.json`, `scripts/terraform-shards.mjs` | Each test file's measured CPU seconds, and the packer that splits the files across CI's Terraform shards from them (`CHECK_INFRA_SHARD=k/n`; tested in `terraform-shards.test.mjs`, `pnpm test:guards`; see [Validating locally](#validating-locally)) |
| `tests/data.tftest.hcl` | The database's and frontend bucket's data-protection controls (5 runs; [Validating locally](#validating-locally)) |
| `tests/ingest.tftest.hcl` | Plan-only: the mirror bucket is private, versioned and TLS only; the ingest Lambda, its schedule targets and freshness alarms exist only with `ingest_image_tag`; its role is scoped to the mirror; the worker and the S3 endpoint policy name the mirror; the freshness alarms breach on missing data |
| `tests/logging.tftest.hcl` | Plan-only: every Lambda's JSON log format and levels, and every log metric filter matching `$.message.event` (see [Logs](#logs)) |
| `tests/assistant.tftest.hcl` | Plan-only: the assistant off by default (nothing created, the API's provider `off`); on, its Lambda, settings and secret-free environment, its runtime secret, the streaming URL, the CloudFront behaviour before `/api/*` with the shared secret, the model proxy (no `vpc_config`, its role's two grants only, its runtime secret holding the key alone, its exact environment), the assistant's invoke grant on the proxy alone and no `bedrock:*` action, the Lambda endpoint and a policy naming only the assistant's role and the proxy, the security groups and their descriptions, the alarms (Anthropic's error names), the deploy role and outputs; refusals of a Bedrock or non-Claude model id, a missing, malformed or unwanted `anthropic_api_key`, unreserved concurrency and a cap that passes the database-connection sum |

## Decisions

### Database: RDS PostgreSQL 17, not Aurora Serverless v2

`db.t4g.micro` (2 burstable vCPU, 1 GiB) runs single-AZ with 20 GiB gp3
(autoscaling to 50). It is encrypted with a customer-managed KMS key by
default (§ Database encryption key below), and has 7-day
automated backups with PITR, deletion protection, `prevent_destroy` and a
final snapshot under a per-stack unique name (§ Tearing down).
Performance Insights and Enhanced Monitoring are off, and the PostgreSQL log
goes to CloudWatch (30 days) with slow statements over 1 s. Minor versions
auto-upgrade in the Sunday window.

- **Recovery point (RPO):** single-AZ can lose about the last **5 minutes**
  of writes. A point-in-time restore reaches only `LatestRestorableTime`,
  which trails the present by about five minutes because RDS uploads the
  transaction logs every five minutes; Multi-AZ (`db_multi_az`, the full
  tier) covers a lost host or AZ with no loss
  ([docs/deployment.md § Restoring the database](../docs/deployment.md#restoring-the-database)).
- **Changes wait for the maintenance window:** `apply_immediately = false`,
  so an instance or engine change in an apply (class, storage, a static
  parameter, an engine version) is only scheduled and lands in the Sunday
  01:30–02:30 UTC window; until then it shows under `PendingModifiedValues`
  in `aws rds describe-db-instances`. Set it to `true` for a single apply
  when a change can't wait.
- **Events:** an RDS event subscription sends the instance's failure, low
  storage, availability, failover, recovery, restoration, deletion,
  maintenance, security-patching and notification events to the alerts
  topic (whose policy lets `events.rds.amazonaws.com` publish for this
  instance only). The routine `backup` category is left out; RDS has no
  "backup failed" event, so the restore rehearsal is what proves backups.
- **CPU credits:** RDS runs T4g in Unlimited mode, so an empty credit
  balance is billed (surplus credits), not throttled. `rds-cpu-credits`
  warns as the balance nears zero and `rds-cpu-surplus-charged` pages on any
  charged surplus.

| | RDS t4g.micro (chosen) | Aurora Serverless v2, min 0 ACU |
| --- | --- | --- |
| Idle cost | ~$14/mo (instance + storage) | ~$2/mo storage while paused |
| Busy cost | same | $0.12/ACU-h: 0.5 ACU for 8 h × 22 d ≈ $11; always-on 0.5 ACU ≈ $44 |
| First request after idle | instant | ~15 s resume from auto-pause, so the login page times out or hangs |
| Driver / behaviour | same `pg` + PG 17 as local | same, but I/O is billed per request and storage per GB-month |

For a client tool that people open a few times a week, the ~15 s cold resume
on the first request is the deciding factor. A t4g.micro is also cheaper than
Aurora unless it would sit paused for most of the month. Revisit if the DB
sits idle for weeks at a time and a slow first request becomes acceptable.
Multi-AZ (`db_multi_az`) doubles the instance cost. Single-AZ recovery after
an AZ failure means a restore (minutes to about an hour), which is acceptable
here.

**Connections.** RDS sets max_connections from the instance's memory
(`DBInstanceClassMemory / 9531392`): ~80 on the default `db.t4g.micro`, ~180
on the `db.t4g.small` production runs (`prod.tfvars`); `SHOW max_connections`
gives the exact figure. A Lambda container serves one request at a time, so
every request path holds at most one pooled connection at a time (audited
for issue #541; docs/architecture.md § Connections per request), and the
second is headroom: the API is capped at 25 concurrent containers ×
a `pg` pool of 2 (`DB_POOL_MAX`, `lambda.tf`) = 50, the worker at 8 × a pool
of 2 = 16, plus the migrator's 2: 68 at the very worst, under the micro's
limit with room for the operator and RDS's own, and a third of the small's.
With `assistant_enabled`, the assistant adds its cap × a pool of **1**
(`assistant.tf`: one message per container, which holds one connection at
a time), 2 at the default: 70, the precondition's ceiling, so raising
`assistant_reserved_concurrency` means lowering another cap or redoing this
sum first (`tests/assistant.tftest.hcl` refuses 3).
Before issue #541 the API was 10 × a pool of 5, the same 50, and a single
cold load of the Project tab (about 10 panels at once) hit the cap of 10.
Raising a reserved concurrency or a pool means redoing this sum. RDS
Proxy isn't used: its minimum bill (~$22/month) is more than the DB at this
scale. An alarm fires at 60 connections.

### Database encryption key: customer-managed, decided before the first apply

`rds_customer_managed_key` (default `true`) encrypts the instance, its
backups and snapshots with `alias/water-management-rds` (`kms.tf`); `false`
uses RDS's AWS-managed `aws/rds` key. RDS fixes the key at creation, so
flipping the variable later forces a new instance, which `prevent_destroy`
refuses; changing keys on a live database means snapshot → copy under the
new key → restore to a new instance.

- **Why on:** only a CMK lets a snapshot be shared with another account or
  AWS Backup copy it into another account's vault (`aws/rds`'s policy is
  immutable). That keeps a backup account in the Organization and a
  handover to the client's own account possible. Cost $1/month, $3 from
  the third year of yearly rotation.
- **Key policy:** the account administers the key (including
  `kms:PutKeyPolicy`, so it can't be locked out) but can't use it; use and
  `kms:CreateGrant` only through RDS in this region and account
  (`kms:ViaService`, `kms:CallerAccount`, `kms:GrantIsForAWSResource`).
- **Guards:** `prevent_destroy`, the 30-day maximum deletion window, yearly
  automatic rotation. Deleting the key loses the database and every backup;
  disabling it stops the instance within hours.
- **Alarm:** an EventBridge rule (`rds_kms_key_change`) pages the regional
  alerts topic on CloudTrail's `DisableKey`, `ScheduleKeyDeletion`,
  `PutKeyPolicy` and `RevokeGrant` for this key, matched by key ID or ARN
  (the only forms those APIs accept, so an alias can't dodge it), failed
  attempts included. The topic admits only that rule
  (`AllowEventBridgeKmsKeyAlarm`: `events.amazonaws.com`, `aws:SourceAccount`,
  `aws:SourceArn` = the rule). It needs a CloudTrail trail covering the
  region (step 7a checks). An apply that changes the key policy fires it
  too, as expected. What to do when it fires:
  [docs/deployment.md § Runbooks](../docs/deployment.md#runbooks).
- **Not shared** with the secrets (they stay on `aws/secretsmanager`, so no
  Lambda role needs `kms:Decrypt`) or the buckets (SSE-S3).
- **Performance Insights**, if it is turned on (`local.db_performance_insights`
  in `rds.tf`), takes the same key; its key can't change once PI is on.

The tradeoffs table and the AWS sources are in
[docs/deployment.md § Decide before the first apply](../docs/deployment.md#decide-before-the-first-apply).

### Secrets: estate pattern (private `infra-secrets` + sops), RDS-managed master

| Secret | Source | In Terraform state? |
| --- | --- | --- |
| RDS master (`water`, schema owner) | `manage_master_user_password`: RDS generates it, stores it in Secrets Manager and rotates it (every 7 days by default) | **No.** Only the migrate Lambda reads it, at run time |
| `water_app` password | sops `db_app_password` → the API's and worker's runtime secrets (`DATABASE_URL`) + the migrate Lambda's (`WATER_APP_PASSWORD`) | **No.** Ephemeral variable → write-only value |
| `AUTH_JWT_SECRET` | sops `auth_jwt_secret` → the API's and worker's runtime secrets (the worker's re-run job stamps the runs it stores) | **No.** Ephemeral variable → write-only value |
| Alert unsubscribe-token secret | sops `alerts_token_secret` → the worker's runtime secret | **No.** Ephemeral variable → write-only value |
| TOTP sealing key (two-step sign-in) | sops `app_encryption_key` → the API's runtime secret | **No.** Ephemeral variable → write-only value |
| Stripe API key and webhook signing secret (issue #641) | sops `stripe_secret_key`, `billing_webhook_secret` → the API's runtime secret, only while `billing_provider = "stripe"` (left out of it under `manual`, the default; plan refuses `stripe` without both or with a test key; docs/deployment.md § Turning on Stripe) | **No.** Ephemeral variable → write-only value |
| CloudFront shared secret | `random_password` → the API's runtime secret (write-only), and CloudFront's origin header | **Yes**, in `random_password.cloudfront_shared_secret` and the distribution: `custom_header` isn't a write-only argument |

**No secret sits in a Lambda's environment** (issue #126). Environment
variables come back in plain text from `lambda:GetFunctionConfiguration`,
which the deploy role holds and AWS's `ReadOnlyAccess` grants, so any reader
could have forged a session. Instead `secrets.tf` gives each of the API,
worker and migrate Lambdas its own Secrets Manager secret
(`water-management/runtime/<role>`), a JSON object with exactly the keys that
Lambda uses, and its environment holds only `RUNTIME_SECRET_ARN` and
`RUNTIME_SECRET_VERSION`. `backend/src/config/runtimeSecrets.ts` reads it once
per cold start, before the config checks, and refuses to start on a missing
or extra key. One secret per Lambda rather than one shared, so each role reads
only what it uses: the worker never holds the CloudFront secret, the API never
holds the unsubscribe key, migrate holds only the password it sets. The
renderer holds no secret, and the fetcher none unless `station_api_feeds` is
on: then its own secret holds the X25519 key that opens station API feeds'
saved keys (issue #784; docs/deployment.md § Station API feeds). The API's
secret holds the Stripe pair only while `billing_provider` is `stripe`
(`local.runtime_secret_keys_off`). The residual copy outside Secrets Manager is the
CloudFront secret in the distribution's origin header, readable with
`cloudfront:GetDistributionConfig`; it only lets a caller past the WAF to the
Function URL, where the app's own auth still applies.

**No sops value sits in Terraform state or a saved plan** (issue #126).
`scripts/tf.sh` runs Terraform under `sops exec-env`, which hands each key
over as an ephemeral variable (`TF_VAR_<key>`; Terraform never persists an
ephemeral value), and those variables reach only `secret_string_wo`, the
write-only argument of each runtime secret's version (Terraform sends it to
AWS and keeps no copy; the tftest checks the plan holds no `secret_string`
and that the values are ephemeral). Because nothing is stored,
Terraform can't see a changed sops value: `runtime_secret_version`
(`secret_string_wo_version`) is the signal to write again, and `tf.sh` derives
it from the sops file's plaintext `sops.lastmodified` (awk over the `sops:`
block, nothing decrypted for it), so every sops edit rotates by itself
([§ Rotating secrets](#rotating-secrets)). Needs Terraform 1.11+ and the AWS
provider's 6.x line, both pinned in `main.tf`.

Why variables rather than the carlpett/sops provider's `ephemeral
"sops_file"`: Terraform's test mocks can't open an ephemeral resource before
1.17 (hashicorp/terraform#38928), and the whole mocked suite runs through
`secrets.tf`. Once `.terraform-version` is 1.17+, an ephemeral `sops_file`
(mocked with `mock_ephemeral`) could replace `tf.sh`.

**What stays in state:** the CloudFront shared secret, twice (the
`random_password` and the distribution's origin header). The header argument
isn't write-only, so no ephemeral source could reach it. A reader of state
could call the Function URL directly, past the WAF, where the app's own auth
still applies; it can't forge a session. The state bucket is SSE-encrypted,
private to this account, and versioned, and **old state versions written
before this change still hold the earlier plaintext** (the sops values, the
old alert-token secret): the stack was first applied after this change (2026-10-04), so there are
none; had it been applied before, rotating each sops value once after this
change would have retired them.

This follows the estate. project-flakey uses the same RDS-managed master plus
app secrets from sops. The master is kept out of state because it is the one
credential that bypasses RLS. The cost of that choice is the Secrets Manager
VPC endpoint (~$9.56/month in af-south-1, ~$7.30 in us-east-1). The alternative, a sops-supplied master password
in the migrate Lambda's env, would save that but put the owner credential in
the Lambda config. The runtime secrets now share that endpoint.

The migrate Lambda sets `water_app`'s password as a **SCRAM-SHA-256
verifier** computed in the Lambda, so the plaintext never reaches Postgres or
its logs. It then verifies that the role is not SUPERUSER, BYPASSRLS,
REPLICATION or CREATEROLE, and fails the deploy if it is. (On RDS the owner
is `rds_superuser`, and PostgreSQL 16+ won't let a non-superuser even mention
`NOSUPERUSER`/`NOBYPASSRLS` in `ALTER ROLE`, so the attributes are checked
rather than set.)

Deploy trust boundary: the deploy role can update the migrate Lambda's code,
and that code runs with owner credentials. That is the same boundary as
deploying the API. It is gated by the `production` environment's required
reviewer.

### Region

`aws_region` has no default, on purpose: it is set in tfvars. Any region but
af-south-1 fails the plan unless `data_outside_south_africa = true`, because
the privacy notice tells users their data is stored in South Africa: rewrite
its §6 (and get the client's agreement, POPIA s72) before setting it
(`refuses_a_region_outside_south_africa_by_default` in the guardrail tests). The decision
(**af-south-1**, with SES in the same region, 2026-09-26) and its
reasoning, with sources, are in
[docs/deployment.md § Region](../docs/deployment.md#region-recommendation).
In short: SES, its DKIM/MAIL FROM feedback endpoints and the SES API VPC
endpoint all exist in af-south-1, so nothing forces a second region; it is an
opt-in region and costs more (see [Cost](#cost)). SES and its DNS follow
`aws_region` automatically, including af-south-1's regional DKIM domain
(`dkim.af-south-1.amazonses.com`, tested). The ACM certificate, WAF, the
CloudFront alarm and its SNS topic are always in us-east-1, and so is the
tfstate bucket. The two SNS topics exist because a CloudWatch alarm can only
notify a topic in its own region; the budgets and Cost Anomaly Detection use
the us-east-1 one ([§ Budget alerts](#budget-alerts)).

### Smaller calls

- **arm64 Lambdas**, ~20% cheaper per GB-s. The bundle is pure JS (`bcryptjs`,
  not native bcrypt).
- **No www alias.** `www.icwbt.jaredhoward.com` isn't worth a SAN,
  records and a redirect.
- **A former hostname is an alias of the same distribution**, not a second
  distribution (`redirect_domains`): `spa_rewrite` 301s its pages (the query
  as sent, `rawQueryString()`, never rebuilt from the parsed
  `querystring`, which reorders names), its
  `/api/*` keeps answering (one-click unsubscribes, logger pushes), and the
  certificate covers it as a SAN. A second distribution would have meant
  moving the alias between distributions, which CloudFront only allows once
  the first has let go of it: minutes with the old address down.
- **Own response-headers policies** (`security_headers.tf`) instead of the
  managed SecurityHeadersPolicy: HSTS 2 years with subdomains (no preload —
  only a registrable domain can be preloaded), nosniff, `X-Frame-Options:
  DENY`, `X-XSS-Protection: 0`, Referrer-Policy, Permissions-Policy and COOP,
  all with `override`. The API behaviour gets `default-src 'none'`.
- **CSP in two layers.** SvelteKit's static build has one inline bootstrap
  script whose hash changes every build, so it can't be pinned in Terraform.
  The CloudFront header carries everything build-independent (`default-src
  'self'`, `object-src 'none'`, `base-uri`, `form-action`, `frame-ancestors
  'none'`, `connect-src 'self'`) plus `script-src 'self' 'unsafe-inline'`;
  SvelteKit's `<meta>` CSP (`csp.mode = 'hash'` in `frontend/vite.config.ts`) adds `script-src 'self'
  'sha256-…'`. Browsers enforce both, so only the hashed bootstrap and
  same-origin files run. `scripts/check-csp.mjs` fails the frontend deploy if
  the meta policy is missing, so the header's `'unsafe-inline'` can never be
  the effective policy. `style-src` keeps `'unsafe-inline'`: Svelte templates
  and uPlot set inline `style` attributes, which nothing narrower allows (an
  accepted risk; CSS can't run script). One third-party origin pair only:
  once `waf_captcha_integration_url` is set, `script-src` and `connect-src`
  (header and meta) add the account's CAPTCHA SDK origin and its challenge
  script's, and `media-src` allows `data:` for the puzzle's audio (the
  sign-in CAPTCHA below; docs/security.md § Sign-in CAPTCHA).
- **Sign-in CAPTCHA** (`waf.tf` `SignInCaptchaPerIP`, priority 1 between the
  auth block and the site-wide limit): a rate-based rule on `POST
  /api/auth/login` (decoded, normalised, lower-cased path) whose action is
  `CAPTCHA` past `waf_signin_captcha_per_5min` (default 20, 10–99) per IP in
  5 minutes, immunity 300 s; `waf_signin_captcha_action = "COUNT"` is the
  switch-off. `aws_wafv2_api_key.captcha` (us-east-1, CloudFront scope,
  token domain `var.domain_name`) is the CAPTCHA JavaScript API key; outputs
  `waf_captcha_script_url` and `waf_captcha_api_key` (sensitive) feed the
  frontend build. The integration URL isn't a Terraform attribute (the ACL's
  `application_integration_url` is only filled for the ATP/ACFP rule groups),
  so it is a variable, read once with `aws wafv2 list-api-keys`.
- **PriceClass_All**: AWS's price-class table ([CloudFront pay-as-you-go pricing](https://aws.amazon.com/cloudfront/pricing/pay-as-you-go/)) puts South Africa, Kenya, Nigeria, Egypt and the Middle East only in PriceClass_All, so
  100 or 200 would serve SA users from Europe or Asia. At this traffic the
  difference in price is cents.
- **WAF has no AWS managed rule groups.** The common rule set blocks bodies
  over 8 KB, and series uploads are ~1 MB.
- **Frontend bucket name** carries the account ID (S3 names are global).
- **Migrations before code.** The deploy runs migrations first, so every
  migration must work with the API version still serving (expand/contract).

## Cost

Idle to light use, on-demand, us-east-1. The rows split the us-east-1 line
items of [docs/deployment-tiers.md § Minimal
deployment](../docs/deployment-tiers.md#minimal-deployment) further, and
`scripts/guards/tier_totals.mjs` adds them up: to the Total here, and each
group of rows to the line item it splits. Each row is one amount, not a
range.

| Item | $/month |
| --- | --- |
| RDS db.t4g.micro single-AZ (730 h × $0.016) | 11.68 |
| RDS gp3 20 GiB | 2.30 |
| RDS backups (free up to the provisioned size) | 0 |
| Secrets Manager interface endpoint, 1 AZ | 7.30 |
| SES API interface endpoint, 1 AZ | 7.30 |
| SQS interface endpoint, 1 AZ (job wake-ups, `jobs.tf`) | 7.30 |
| SQS + EventBridge (the 5-minute tick: ~8,600 invocations) | ~0 |
| SQS polling by the six event sources (`jobs`, `fetch-requests`, `ingest-results`, `render-requests`, `render-results`, `mail-events`: ~0.65 M receives a month each, ~2.9 M past the free tier, at $0.40 a million) | ~1.16 |
| ECR: the renderer image (~0.7 GB compressed, plus what later releases don't share; ~1 GB at $0.10; up to 10 releases kept) | ~0.10 |
| The data mirror (`ingest.tf`): ~6 GB of Zarr in S3 at $0.023 (0.14) + 30 days of old versions and the ingest image in ECR (~0.10, estimated), a few seconds of Lambda a day; its two freshness alarms are in the alarms line once `ingest_image_tag` is set | ~0.24 |
| S3 reports bucket (PDFs of ~1 MB, 7 days) | ~0 |
| S3 packs bucket (an issued pack's PDF, ~1 MB, kept 10 years) | ~0 |
| S3 interface endpoint, 1 AZ (the worker's check of a pack PDF before recording its hash, `packs.tf`; also the API's DEM reads and migrate's reference loads, at $0.01/GB) | 7.30 |
| S3 tiles bucket (~3.5 GB: the basemap, relief and glyphs) and reference bucket (a few hundred MB), at $0.023, `map_data.tf` | ~0.10 |
| SES sending ($0.10 / 1,000 emails) | ~0 |
| Secrets Manager (the RDS master secret + the API, worker and migrate runtime secrets, `secrets.tf`; reads are one per cold start, $0.05 / 10,000) | 1.60 |
| WAF: ACL + 6 rules (+ $0.60 / 1M requests; CAPTCHA solves $0.40 / 1,000, only under pressure) | 11.00 |
| Route 53 child zone (bootstrap-owned, billed here) | 0.50 |
| KMS `alias/water-management-sops` (bootstrap-owned) | 1.00 |
| KMS `alias/water-management-rds` (`rds_customer_managed_key`, default on; +$1 at each of the first two yearly rotations; requests within the free tier) | 1.00 |
| CloudWatch: 50 alarms, 47 until the renderer is on (counted in [docs/deployment-tiers.md § The alarms](../docs/deployment-tiers.md#the-alarms)), +10 with the assistant and its model proxy (costed in its own table below), and 4 more once `ingest_image_tag` is set (`mirror-lag-rnl`, `mirror-lag-sat`, `mirror-ingest-errors`, `mirror-backfill-failed`; `ingest.tf`, `ingest_backfill.tf`), and 4 more with `dam_observations_enabled` (`dam-pass-waterbodies`, `dam-pass-wofs`, `dam-recency-wofs`, `dam-recency-waterbodies`, ≈ $0.40; `dam_observations.tf`), and 1 more with `climate_indices_enabled` (`mirror-lag-indices`, ≈ $0.10; `climate_indices.tf`), and 1 more with `c3s_enabled` (`mirror-lag-c3s`, ≈ $0.10; `c3s.tf`), and 1 more with `billing_provider = "stripe"` (`billing-orphan-failed`, its log metric filter on the API's log group, ≈ $0.10; docs/deployment.md § Billing alarms) (incl. the CloudFront request-flood, egress (bytes) and WAF blocked-requests alarms in us-east-1, the self-check-failed, mail-send-failed, run-stamp-drift, unhandled-error, client-error, login-failed, job-dead, feed-fetch-failed and report-render-failed log metric filters, the jobs backlog, alert-storm and alert-mail-failure embedded metrics, worker throttles, the worker heartbeat and tick-delivery failures, the six DLQ new-arrival alarms (jobs, the two feed and two render DLQs, mail-events; one metric each, metric math is free), fetcher errors and throttles, the fetch-requests and render-requests message age, renderer errors, throttles and duration, RDS CPU surplus credits charged) | 5.00 |
| CloudWatch: 12 custom metrics that report every hour, at $0.30 (the worker's 8 embedded metrics and the 4 its log group's filters feed; the rest bill only for the hours they report in: [docs/deployment-tiers.md § Custom metrics and logs](../docs/deployment-tiers.md#custom-metrics-and-logs)) | 3.60 |
| CloudWatch Logs: the Lambdas' logs and the RDS log export (~0.1 GB, assumed) | ~0.05 |
| Budgets (monthly + daily: an account's first two are free) and Cost Anomaly Detection (free) | 0 |
| CloudFront (PriceClass_All), CF Functions, S3, Lambda (incl. the fetcher: a daily CHIRPS feed is ~5 s at 512 MB; the renderer: ~5 s at 2 GB ≈ $0.0002 a PDF); within the free tiers (Lambda at 1 GB × 10k s would be ≈ $0.13) | ~0 |
| **Total** | **≈ $69** (list prices checked 2026-10-04, CloudWatch's 2026-12-26: its custom metrics, unpriced before, added $3.60 and the alarms, logs $0.75; the database's KMS key added $1.00, the data feeds added ≈ $1.00, server-side reports ≈ $1.30–1.50, the runtime secrets $1.20, the site-wide backstop, sign-in CAPTCHA, tiles and elevation-model rules $1.00 each, the S3 endpoint $7.30) |

**The API Lambda's ceiling.** Reserved concurrency (`lambda_reserved_concurrency`,
25) bounds it: 25 containers × 1 GB busy all month is 64.8 M GB-s, ≈ $1,146 at
af-south-1's arm price ($0.00001768/GB-s), plus up to ≈ $175 of request
charges (Lambda's 10 requests a second per unit of concurrency, $0.27/M), so
≈ $1,320 a month, ≈ $44 a day (≈ $530 at the old cap of 10; issue #541). One
IP at the WAF's `/api/*` limit can keep all 25 busy only with requests of 7.5 s
or more. `lambda-throttles` (essential tier) pages once the API is saturated;
the daily budget reports the spend a day later.

**Request charges have no ceiling.** Every request the WAF allows costs WAF
$0.60/M plus CloudFront $0.010 per 10k HTTPS ($1.00/M at US/EU edges, ~$2.20/M
at Africa's), $1.60–2.80 per million; one it blocks costs the WAF's $0.60/M
only (CloudFront doesn't bill WAF-blocked requests). The per-IP rate limits
(`waf.tf`: 100 on `/api/auth/*`, `waf_dem_rate_limit_per_ip`, default 300,
on the elevation-model routes, `waf_rate_limit_per_ip` on `/api/*`,
`waf_tiles_rate_limit_per_ip` on `/tiles/*`, and
`waf_site_rate_limit_per_ip`, default 5,000, on every path) stop one client,
not a botnet keeping each IP under them. The API's limit doesn't count the
SPA's files, so a cold visit (~150 of them) and the report renderer (which
loads the SPA for every PDF from a few shared Lambda addresses) don't eat
it; the site-wide backstop is there because an unlimited static site would
let one IP run up allowed-request charges until someone acts on the alarm
below, and its default blocks one IP at that alarm's own threshold. A
renderer blocked by any of them is retried with backoff (a WAF `403` has no
`render_token_refused` code, `backend/src/reports/render.ts`), not failed.
**Egress is the other unbounded line, and the map's tiles are where it
lives.** A `/tiles/*` request may move up to 2 MiB (`tiles_range`), about
$0.00023 of CloudFront egress at Africa's edges against ~$0.0000028 of
request charges, so a request count understates it about a hundredfold:
under the site-wide limit alone one IP could pull ~10 GB every 5 minutes
(~$330 a day) without tripping the request alarm. So `/tiles/*` has its own
per-IP rule (`waf_tiles_rate_limit_per_ip`, default 1,000: ~2 GB per 5
minutes at worst), and `cloudfront-bytes` alarms on the first 5 minutes over
`cloudfront_bytes_alarm_gb_per_5min` (default 0.5 GB, against tens of MB
for a busy 5 minutes of real use): one IP at the tiles limit trips it in the
first period; a pull spread under it from many addresses costs ~$12–16 a
day unseen until the daily budget. A botnet at 1,000 requests
a second costs ~$140–240 a day in requests alone. Nothing can cap that without dropping the CSP (the
CloudFront flat-rate plans), so it is alarmed instead, in us-east-1:
`cloudfront-requests` fires on the first 5 minutes over
`cloudfront_requests_alarm_per_5min` (default 5,000, ~20× a busy 5 minutes
for a handful of users: ~250 requests). A flood just under it is 16.7 req/s =
1.44M a day = $2.30–4.03 a day unseen, 2–4% of the default $110 budget; a 1,000 req/s
flood is 60× the threshold and fires in the first period. The variable is held
to 1,000–20,000 (at 20,000 an unseen flood costs $9–16 a day).
`waf-blocked-requests` fires on more than 100 blocks in each of three
5-minute periods: an attack persisting, or a real client (the renderer, an
office NAT) stuck behind a limit. What to do: [docs/deployment.md §
Runbooks](../docs/deployment.md#runbooks), Request flood.

**af-south-1** has higher RDS, endpoint and storage rates (RDS
`db.t4g.micro` $0.021/h against $0.016, gp3 $0.151/GiB against $0.115, an
interface endpoint $0.01309/h against $0.01, so $9.56 a month per AZ against
$7.30), which comes to **≈ $82/month**
(with the database's KMS key and the four endpoints;
[docs/deployment-tiers.md](../docs/deployment-tiers.md) has the line items
and how the endpoint price is worked out).
Check the AWS pricing calculator before you commit to it. The default
`budget_monthly_usd = 110` is set for af-south-1: its ACTUAL 80% alert ($88)
sits above that idle, so it shouldn't fire every month (in us-east-1, 85 was
suggested when the idle read $5 lower; its 80%, $68, is now $1 under it). See [§ Budget alerts](#budget-alerts). Main levers: the four
endpoint AZ counts (`secretsmanager_endpoint_az_count`,
`ses_endpoint_az_count`, `sqs_endpoint_az_count`, `s3_endpoint_az_count`,
all 1 by default), and dropping WAF, which is not
recommended because it is the spend and brute-force guard for the API. A NAT
instead of the endpoints would cost more (~$33 + data), and the fetcher
Lambda outside the VPC (WP-2.10) is what keeps step 2's internet fetches from
needing one.

**The assistant (`assistant_enabled`, off by default) adds ≈ $11.36 a month
fixed**, before any model spend, in af-south-1 on the minimal tier
([docs/deployment-tiers.md § The
assistant](../docs/deployment-tiers.md#the-assistant) works the figure out,
for both tiers and regions; this table repeats it):

| Item | $/month |
| --- | --- |
| `lambda` interface endpoint, 1 AZ (`lambda_endpoint_az_count`; $0.01309/h per AZ, AWS Price List API, AmazonVPC af-south-1, `AFS1-VpcEndpoint-Hours`, publication 2026-11-30; plus $0.01/GB processed). It replaced the bedrock-runtime endpoint one for one, at the same hourly price | 9.56 |
| Its two runtime secrets (the assistant's and the model proxy's, `secrets.tf`) | 0.80 |
| CloudWatch: 10 alarms at $0.10 on the default `alarm_tier = "full"`: 9 essential (errors, throttles, charge-failed, provider-failed, tokens-hourly, free-pool 50% and 80%, the proxy's errors and throttles) and the p95 duration. The 5 custom metrics only its log group feeds bill for the hours someone chats, at most $1.50 ([§ Custom metrics and logs](../docs/deployment-tiers.md#custom-metrics-and-logs)) | 1.00 |
| Lambda (`water-management-assistant`, 1 GB arm64: a turn of ~15 s ≈ $0.0003; the proxy, 256 MB, waiting on the model for most of it) | ~0 |
| **Assistant fixed** | **≈ $11.36** |

Model spend comes on top, **billed by Anthropic, not AWS**: Claude Sonnet
5.5 on the Anthropic API is $2 per million input and $10 per million
output tokens under the default global inference routing (Anthropic's
pricing page, read 2026-12-01; US-only `inference_geo` would be 1.1×), about
$0.10 for a typical turn and capped per project, per person and
deployment-wide in weighted tokens (input + 5 × output, so dollars at the
input price; [docs/deployment.md § The
assistant](../docs/deployment.md#the-assistant)). The deployment-wide cap
defaults to `assistant_budget_monthly_usd` ($100, 50 M weighted tokens) at
that price, and the Anthropic workspace's monthly spend limit, set to the
same figure, is the bill's backstop. **With the assistant on, raise
`budget_monthly_usd` for the fixed cost above (suggested: 125 on the
defaults, the owner's to set;
[docs/deployment-tiers.md § The
assistant](../docs/deployment-tiers.md#the-assistant) has the reasoning)**:
the idle becomes ≈ $94, $6 over the default $110 budget's ACTUAL 80%
line ($88), which would then mail every month. The worst case AWS bounds
is the assistant's own Lambda at its
reserved concurrency (2 × 1 GB all month, ≈ $106 with requests) plus the
proxy's (2 × 256 MB, ≈ $27); the model spend is bounded by the app's caps
and the workspace limit, and `assistant-tokens-hourly` reports it within
the hour.

These are the minimal (default) figures. The full, highly available
configuration (Multi-AZ `db.t4g.small`, endpoints in 2 AZs, ≈ $171 in
af-south-1, ≈ $138 in us-east-1) is costed in
[docs/deployment-tiers.md](../docs/deployment-tiers.md).

### Budget alerts

All of these publish to the **us-east-1** alerts topic (`alarms.tf`), not the
regional one: af-south-1 is an opt-in region, and AWS documents Budgets → SNS
only as "same account". Billing data refreshes at least daily, so each one
lags spend by up to a day; the Lambda concurrency caps and the CloudWatch
alarms are what bound and report a runaway while it happens.

| Alert | Fires when | Notes |
| --- | --- | --- |
| Daily budget, ACTUAL 100% | a single day costs more than `budget_daily_usd` (default `ceil(budget_monthly_usd × 2.25 / 30)` = **$9** on $110, ~3.3× af-south-1's ~$2.70/day idle) | The first-month guard: works from day one. Daily budgets support ACTUAL only, no FORECASTED. At most one mail a day. |
| Monthly, ACTUAL 80% | the month's spend passes $88 (on the default $110) | Early warning, set above the idle so it doesn't fire every month. |
| Monthly, ACTUAL 100% | the month's spend passes the budget | |
| Monthly, FORECASTED 100% | AWS forecasts the month past the budget | Needs ~5 weeks of cost history, so it is silent through the first month. |
| The assistant's model spend | not an AWS budget | Anthropic bills the model, so no AWS budget sees it: the Anthropic workspace's monthly spend limit (set to `assistant_budget_monthly_usd`) is the backstop, the app's caps and `assistant-tokens-hourly` the real-time signal. |
| Cost Anomaly Detection | one service's spend jumps, total impact ≥ `cost_anomaly_threshold_usd` (off by default; set $10 after the first apply, [§ Operator steps](#operator-steps) step 11) | AWS-services monitor, free, needs ~10 days of history. Off for the first apply because an account holds one services monitor and AWS may have made it already. |

Each topic's policy admits only this account (`aws:SourceAccount`, plus
`aws:SourceArn` on CloudWatch's `…:alarm:*` and Budgets' `arn:aws:budgets::<acct>:*`,
as AWS's docs show; Cost Anomaly Detection's documented example uses
`aws:SourceAccount` alone), so another account's alarm or budget can't
publish through it.

## Operator steps

Claude does not run any of these, and none of them print a secret. Replace
`<region>` with the chosen region (e.g. `af-south-1`).

1. **Account.** Create the bootstrap config
   `~/github/infra-secrets/water-management/bootstrap.tfvars`
   (`create_subdomain = true`; committed and pushed there, and its
   `github_subject_prefix` read from GitHub, docs/deployment.md § 1) per
   Runbook A in `~/github/project-mgmt/docs/runbooks.md`, **with
   `region = "us-east-1"`**, whatever `aws_region` this stack will use. The
   bootstrap creates the tfstate bucket and the sops KMS key in its `region`,
   and this repo's backend reads state from us-east-1 only (`main.tf`,
   `backend "s3"`); a bootstrap run with `af-south-1` puts the bucket where
   `terraform init` can't find it. The workload region is `aws_region` in
   `prod.tfvars` (step 6), not the bootstrap's. Then run it:
   - `aws sso login --profile mgmt && aws sso login --profile dns-parent`
   - `cd ~/github/templates && ./scripts/new-project-account.sh water-management --plan`
   - `cd ~/github/templates && ./scripts/new-project-account.sh water-management`
     (a `NotSignedUp` / `SubscriptionRequiredException` in stage 2 means the
     new account is still activating: wait a few minutes and re-run)

   Then give your SSO user `AdministratorAccess` on the new account in
   Identity Center (Runbook D; the bootstrap doesn't) and add the profile:
   `aws configure sso --profile water-management` (same start URL as `mgmt`,
   default region us-east-1).

   Wait until the child zone's delegation resolves:
   `dig +short NS water-management.jaredhoward.com` (and, since issue #551,
   `icwbt.jaredhoward.com`, the zone made by hand: docs/deployment.md § Moving
   the site to a new domain). ACM validation hangs
   until it does.
2. **Region (af-south-1 only).**
   `aws account enable-region --region-name af-south-1 --profile water-management`,
   then poll `aws account get-region-opt-status --region-name af-south-1 --profile water-management`
   until it shows `ENABLED`.
3. **Lambda concurrency quota, before the first apply.** A new account's
   concurrent-executions quota is 10 and AWS keeps 10 unreserved, so any
   reservation fails until it is raised. The quota must cover the sum of the
   reservations plus 10: at the defaults 25 (API) + 1 (migrate) + 8 (worker)
   + 2 (fetcher) + 2 (renderer) + 2 (mirror ingest) + 2 (assistant) + 2 (its
   model proxy, the same `assistant_reserved_concurrency`; both counted by
   the pre-apply check even while `assistant_enabled` is false) + 10 =
   **54**. Ask for 1000 (the usual
   default) and wait for it to be granted before planning the first apply.
   **Raising a reservation on a live account** (issue #541 took the API
   from 10 to 25, so 33 → 48) needs the same check first: an apply asking
   for more than the quota leaves unreserved fails, and the function keeps
   its old cap. Read the quota and what is reserved now, before the plan:
   `aws service-quotas get-service-quota --service-code lambda --quota-code L-B99A9384 --region <region> --profile water-management --query Quota.Value`
   and `aws lambda get-account-settings --region <region> --profile water-management --query AccountLimit.UnreservedConcurrentExecutions`
   (the unreserved part must stay at least 10 after the raise, so it must
   be at least 10 + the increase now; `scripts/preapply-check.sh` does the
   sum).
   `-1` (unreserved) is refused by the variables' validation: it would lift
   the spend and DB-connection caps.
   `aws service-quotas request-service-quota-increase --service-code lambda --quota-code L-B99A9384 --desired-value 1000 --region <region> --profile water-management`
   Check it with `scripts/preapply-check.sh` (step 7a), which sums the
   reservations from `variables.tf` and your tfvars (with the fetcher's 2
   more when they set `station_api_feeds = true`), or by hand with
   `aws service-quotas get-service-quota --service-code lambda --quota-code L-B99A9384 --region <region> --profile water-management --query Quota.Value`.
4. **Billing access for budgets.** As the account root: Account → "IAM user
   and role access to Billing information" → Activate. Until then, set
   `budget_monthly_usd = 0` (skips both budgets). Cost Anomaly Detection is
   off by default (`cost_anomaly_threshold_usd = 0`), so the first apply
   can't fail on an existing monitor; step 11 turns it on.
4a. **SES endpoint service check** (read-only, before the first plan): confirm
   the SES API endpoint service exists in the region (it launched Dec 2025):
   `aws ec2 describe-vpc-endpoint-services --service-names com.amazonaws.<region>.email --region <region> --profile water-management --query 'ServiceDetails[].ServiceName'`.
   An empty result means the apply would fail on `aws_vpc_endpoint.ses`.
   `scripts/preapply-check.sh` (step 7a) runs this check too.
5. **Secrets** in the private repo. The key list is in
   [`prod.sops.yaml.example`](./prod.sops.yaml.example). Generate the values
   with `openssl rand -hex 32` (JWT, alert-token secret, app encryption
   key) and `openssl rand -hex 24` (db password) inside the editor; the
   report-download signing key (`cloudfront_private_key`) is an RSA key pair
   whose public half goes in `prod.tfvars.sops`
   ([docs/deployment.md § The report-download signing key](../docs/deployment.md#the-report-download-signing-key)).
   - `cd ~/github/infra-secrets && ./bin/sops-init.sh --project water-management --region us-east-1`
     (the KMS key lives in the bootstrap region)
   - `cd ~/github/infra-secrets && AWS_PROFILE=water-management sops water-management/prod.sops.yaml`
   - Commit and push `infra-secrets`.
6. **Non-secret config.** Following the estate pattern (feohledger,
   threkir), keep it in the private repo, sops-encrypted (binary format,
   the same `alias/water-management-sops` key), as
   `~/github/infra-secrets/water-management/prod.tfvars.sops`, based on
   [`terraform.tfvars.example`](./terraform.tfvars.example). Create and edit
   it with `AWS_PROFILE=water-management sops ~/github/infra-secrets/water-management/prod.tfvars.sops`;
   `tf.sh`, `preapply-check.sh`, `postapply-check.sh` and `restore-db.sh`
   take the `.sops` file as their var file and decrypt it to a private
   temporary copy that is removed when they exit. Confirm
   `rds_customer_managed_key` there (default `true`): it can't be changed
   after the first apply (§ Database encryption key).
7. **Backend config:**
   `cd ~/github/project-water-management/infra && printf 'bucket = "water-management-tfstate-%s"\n' "$(aws sts get-caller-identity --profile water-management --query Account --output text)" > backend.config`
7a. **Pre-apply check** (read-only; needs step 7's `backend.config`):
   `cd ~/github/project-water-management/infra && ./scripts/preapply-check.sh --profile water-management --var-file ../../infra-secrets/water-management/prod.tfvars.sops`
   PASS/FAIL per check, exit 1 on any FAIL: the Lambda concurrency quota
   (step 3; the sum of every `*_reserved_concurrency`, `variables.tf`
   defaults overridden by plain numbers in the tfvars, + 10; `--reserved <n>`
   to give the sum yourself), the state bucket from `backend.config` and the
   `alias/water-management-sops` key existing in **us-east-1**, the SES
   endpoint service (step 4a) and the RDS instance class offering the
   PostgreSQL major `rds.tf` pins, and `cloudtrail`: some trail covering
   the region (multi-region, or homed there) is logging and records write
   management events without excluding `kms.amazonaws.com` (classic or
   advanced event selectors). The database KMS key alarm (`kms.tf`) is an
   EventBridge rule on "AWS API Call via CloudTrail" events, which reach
   EventBridge only through such a trail
   ([EventBridge: events from CloudTrail](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-service-event-cloudtrail.html));
   without one the alarm is silently dead. The stack doesn't create a trail,
   on purpose: an **Organization trail** from the management account
   (`personal-mgmt`) covers every member account at once, and a second trail
   here would be a billed second copy of the management events. If the check
   FAILs, create (or fix) the Organization trail in the management account:
   multi-region, logging, management events Read/Write = All (or Write), KMS
   events not excluded; its first copy of management events is free, the S3
   storage cents a month. Only if the Organization can't have one, create a
   multi-region trail in this account the same way. Skipped when
   `rds_customer_managed_key = false`. The region comes from the tfvars'
   `aws_region` (or `--region`). Plan only once it passes.
8. **Plan, review, apply** from a checkout on the current `main`
   (`git -C ~/github/project-water-management pull --ff-only` first): a plan
   from an older checkout proposes undoing whatever `main` has fixed since
   (2026-10-05: a stale checkout's plan wanted to put back an
   `rds.force_ssl` diff #430 had removed).
   - `cd ~/github/project-water-management/infra && AWS_PROFILE=water-management terraform init -backend-config=backend.config`
   - `mkdir -p -m 700 ~/.cache/water-management && cd ~/github/project-water-management/infra && AWS_PROFILE=water-management ./scripts/tf.sh plan -var-file=../../infra-secrets/water-management/prod.tfvars.sops -out="$HOME/.cache/water-management/prod.tfplan"`
   - `cd ~/github/project-water-management/infra && ./scripts/preapply-check.sh --profile water-management --plan "$HOME/.cache/water-management/prod.tfplan"`
   - `cd ~/github/project-water-management/infra && AWS_PROFILE=water-management ./scripts/tf.sh apply "$HOME/.cache/water-management/prod.tfplan" && rm -f "$HOME/.cache/water-management/prod.tfplan"`

   The middle step, on **every** plan (issue #975): `preapply-check.sh
   --plan` checks each Lambda environment the plan changes against the
   production check (`backend/src/config/production.ts`) of the backend
   release that is live, the newest published `backend@X.Y.Z` (`--release
   backend@X.Y.Z` if production runs another). A FAIL names the role, the
   variable and the check's reason, never a value, and means the live code
   would refuse to start on that environment (2026-12-02: an apply set
   `ASSISTANT_PROVIDER=anthropic` under backend@0.26.2, and the API was down
   for two hours). Don't apply it: release and deploy the backend that
   accepts the setting first, then plan again. Code that accepts new config
   deploys before the config does. Values Terraform marks sensitive or knows
   only after the apply, and the runtime secrets, aren't checked.

   `tf.sh` decrypts `prod.sops.yaml` in memory and passes the runtime secrets
   as ephemeral variables; the apply needs them again (a saved plan doesn't
   keep them), which is why it goes through `tf.sh` too. A saved plan no
   longer holds the sops values, but it still holds a copy of state, and so
   the CloudFront shared secret, and every variable value from
   `prod.tfvars.sops` in plaintext, so it is still written outside the repo and
   deleted once applied. If you don't apply it, delete it
   yourself: `rm -f ~/.cache/water-management/prod.tfplan`. `.gitignore`
   also ignores `*.tfplan` as a backstop.

   The first apply takes ~20 minutes (RDS plus CloudFront). Confirm **both**
   SNS email subscriptions afterwards: the regional topic and the us-east-1
   topic (the us-east-1 one carries every budget and cost-anomaly alert).
   Then run the post-apply check (read-only):
   `cd ~/github/project-water-management/infra && ./scripts/postapply-check.sh --profile water-management --var-file ../../infra-secrets/water-management/prod.tfvars.sops`
   (add `--redirect-from <host>` for each former hostname while
   `redirect_domains` holds one: `--redirect-from water-management.jaredhoward.com`
   since issue #551). It FAILS while a subscription is still `PendingConfirmation`, and checks
   the RDS event subscription is `active`, the renderer's ECR policy (10a),
   SES production access (a WARN until step 8a is granted) and the edge: a
   missing `/x.pdf` and a missing file under `/_app/` answer 404, no
   `?list-type=2` or directory request returns an S3 `ListBucketResult`, and
   the API's Function URL answers 403 without the CloudFront shared secret.
   The edge checks need the site's DNS and certificate live; re-run it after
   the first frontend release (step 10).
   `budget_alert_email` is required and must be a real mailbox; plan
   refuses an empty, malformed or reserved (`example.com` etc.) address.
   `feeds_contact` is required too: the address the data feeds' fetcher
   names in its user agent, which CHC asked for (issue #604); the same
   refusals, and a template's (`you@…`). The repo is public, so it lives only
   in the tfvars.
   Then check that the budgets accepted the topic (no "Invalid SNS topic"
   in the console, or `aws budgets describe-notifications-for-budget --account-id <acct> --budget-name water-management-daily --profile water-management`
   answering without an error).
8a. **SES: verify, then leave the sandbox.** The DKIM, MAIL FROM and DMARC
   records are created by the apply; the identity turns `SUCCESS` once DNS
   propagates (minutes to an hour):
   `aws sesv2 get-email-identity --email-identity icwbt.jaredhoward.com --region <region> --profile water-management --query '{dkim:DkimAttributes.Status,mailFrom:MailFromAttributes.MailFromDomainStatus,verified:VerifiedForSendingStatus}'`.
   A new account is in the **SES sandbox** (200 emails/day, 1/s, and only to
   *verified* addresses), which Terraform can't change. Request production
   access — it is a human review by AWS, usually within a day:
   `aws sesv2 put-account-details --production-access-enabled --mail-type TRANSACTIONAL --website-url https://icwbt.jaredhoward.com --use-case-description "Transactional account email only (email verification, password reset, project invitations) for a low-volume B2B water-modelling tool; no marketing. Bounces and complaints go to the SES suppression list and CloudWatch alarms." --contact-language EN --region <region> --profile water-management`.
   Until it is granted, verify your own address to test
   (`aws sesv2 create-email-identity --email-identity you@example.com --region <region> --profile water-management`):
   mail to it goes through (the send policy allows the recipient's identity,
   which the sandbox checks). Mail to any other address fails with
   `MessageRejected`, the request still answers normally, and the
   `mail-send-failed` alarm fires; expected until production access is
   granted (docs/deployment.md § Email). Check with `aws sesv2 get-account --region <region> --profile water-management --query ProductionAccessEnabled`.
8b. **DMARC.** After 2–4 weeks of clean aggregate reports at
   `dmarc_report_email`, set `dmarc_policy = "quarantine"` and apply.
9. **Wire CI:** `cd ~/github/project-water-management && ~/github/templates/scripts/export-tf-vars.sh infra/`.
   This sets `AWS_REGION`, `FRONTEND_BUCKET`, `CLOUDFRONT_DISTRIBUTION_ID`,
   `LAMBDA_FUNCTION_NAME`, **`MIGRATE_FUNCTION_NAME`**, **`WORKER_FUNCTION_NAME`**, **`FETCHER_FUNCTION_NAME`**, **`RENDERER_FUNCTION_NAME`**, **`RENDERER_ECR_REPOSITORY`**, **`INGEST_FUNCTION_NAME`**, **`INGEST_ECR_REPOSITORY`**, `PUBLIC_SITE_URL` and
   `WAF_CAPTCHA_SCRIPT_URL` (the sign-in CAPTCHA, read by
   `deploy-frontend.yml`) as variables, plus `CLOUDFRONT_DOMAIN_NAME`,
   `REPORTS_BUCKET`, `PACKS_BUCKET`, `TILES_BUCKET`, `REFERENCE_BUCKET`,
   `MIRROR_BUCKET` and the `DB_*` names (unused by the workflows); and `AWS_DEPLOY_ROLE_ARN`,
   `WAF_CAPTCHA_API_KEY` and `LAMBDA_FUNCTION_URL` (debugging only) as
   secrets (every sensitive output). The release preflight (`scripts/release/preflight.mjs`) refuses
   to deploy while any value that deploy reads is empty (`REQUIRED_CONFIG` in
   each deploy workflow).
9a. **Approval gate.** Confirm the `production` environment exists with you
   as a required reviewer:
   `gh api repos/jaredhoward-dev/project-water-management/environments/production --jq '.protection_rules'`.
   If not: `cd ~/github/templates && ./scripts/backfill-prod-environment.sh --apply`.
   Required reviewers need a **public** repo (or GitHub Pro/Team for a
   private one); the release preflight refuses to deploy without them.
10. **First deploy:** backend first (it applies every migration in
    `backend/migrations` and creates `water_app`), then frontend, each by publishing a release
    ([docs/deployment.md § Releasing](../docs/deployment.md#releasing)):
    - `gh release create backend@0.1.0 --target main --title "Backend 0.1.0" --generate-notes`
    - once that deploy has finished: `gh release create web@0.1.0 --target main --title "Web 0.1.0" --generate-notes`

    Approve each in the `production` environment. The backend deploy ends
    with a `/api/health` check through CloudFront; check the site by hand
    too: `curl -s https://icwbt.jaredhoward.com/api/health`.

    **Expected alarm between the apply and this deploy:** the apply creates
    the worker and fetcher with Terraform's stub code, which throws on every
    invocation (`jobs.tf`, `feeds.tf`). The worker's 5-minute tick invokes
    it, so `water-management-worker-errors` goes to ALARM within minutes of
    the apply and emails the alerts topic; the fetcher runs only on a fetch
    request, which the stub worker never sends, so `fetcher-errors` stays
    quiet unless something is queued by hand. `worker-heartbeat` stays OK (a
    failed invocation still counts). Nothing is lost: no job can exist before
    the first release (the API stub answers 503 to every request). The alarm
    clears on the first evaluation period after the backend deploy moves the
    worker to its real code (about 5 minutes). The stubs throw on purpose:
    the same alarm is what should fire if a worker is ever recreated from
    its stub and no release follows, so don't silence it; if you apply long
    before releasing, acknowledge the email and release.
10a. **The report renderer** (after the first backend deploy). That deploy
    pushed the renderer image to ECR, tagged `<version>-<first 12 hex of the
    released commit>` (e.g. `0.1.0-0123456789ab`), and left a notice naming
    the tag and saying the function doesn't exist yet. Set
    `renderer_image_tag` to that tag in `prod.tfvars.sops`
    (`AWS_PROFILE=water-management sops ~/github/infra-secrets/water-management/prod.tfvars.sops`), then plan and apply
    (step 8). Every later backend release moves the function to its own
    image; the tag in `prod.tfvars` is what a (re-)created function starts
    from, and the ECR lifecycle policy never expires the image it names
    (`reports.tf`: a higher-priority rule selects exactly that tag, so the
    keep-the-last-10 rule can't reach it). To move the protection to a newer
    image, set the newer tag and apply. Until the function exists, report
    requests wait in `render-requests` (4 days) and show as "rendering".

    Then check how Lambda was given the image (issue #126). The renderer's
    role may pull from the repository itself (`renderer_ecr_pull`), and the
    repository policy holds the one statement Lambda looks for
    (`renderer_ecr`, Sid `LambdaECRImageRetrievalPolicy`), so Lambda should
    have had nothing to add; nothing holds `ecr:SetRepositoryPolicy`, so if it
    had tried, the apply would have failed rather than widened the policy.
    `aws ecr get-repository-policy --repository-name water-management-renderer --region <region> --profile water-management --query policyText --output text`
    must show exactly that one statement, with its `aws:sourceArn` condition
    naming `water-management-renderer` (`scripts/postapply-check.sh` checks
    the single statement as `ecr-policy`). Any other statement: note it on #126
    and fold its shape into `renderer_ecr` rather than leaving drift.
    **On the second backend release** (the first that moves an existing
    renderer, as the deploy role, with `UpdateFunctionCode`): check the
    deploy's renderer step passed and run the same command again. The deploy
    role holds `ecr:GetRepositoryPolicy` (read) for Lambda's check, never
    `SetRepositoryPolicy`; an `AccessDenied` naming either in the deploy log
    goes on #126.
10b. **SES suppression through the endpoint** (after the first backend
    deploy; issue #126). Step 4a only proves the SES API endpoint service
    exists; it doesn't prove the endpoint carries the SESv2
    `DeleteSuppressedDestination` call the API makes when someone turns
    alert emails back on (`POST /me/alerts/resume`,
    `backend/src/mail/suppression.ts`), or that it honours the endpoint
    policy's `ApiReleasesSuppressedAddress` statement (`ses.tf`). Put a test
    address you own on the suppression list
    (`aws sesv2 put-suppressed-destination --email-address <you> --reason BOUNCE --region <region> --profile water-management`),
    sign in as that account, turn alert emails back on, then check it's gone:
    `aws sesv2 get-suppressed-destination --email-address <you> --region <region> --profile water-management`
    should answer `NotFoundException`. If the resume request fails instead
    (a 500, and an `AccessDenied` or timeout for `DeleteSuppressedDestination`
    in the API's log), the endpoint doesn't carry the call: until that's
    fixed, take an address off the list by hand after someone turns mail
    back on (`aws sesv2 delete-suppressed-destination --email-address <address> --region <region> --profile water-management`),
    and record the finding in #126. The same applies if the first apply
    rejects the endpoint policy itself (the endpoint service not supporting
    custom policies): note it on #126 before removing the `policy` argument.
10c. **RDS event delivery** (at the first deploy, before the database holds
    client data; issue #126). The regional topic's policy lets
    `events.rds.amazonaws.com` publish only with `aws:SourceAccount` = the
    account and `aws:SourceArn` = the DB instance's ARN (`alarms.tf`
    `AllowRdsEvents`), the shape AWS documents in
    [Granting permissions to publish notifications to an Amazon SNS topic](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_Events.GrantingPermissions.html).
    A plan can't prove RDS sends that `SourceArn`, and SNS drops a denied
    publish silently, so prove it once. `postapply-check.sh` already checks
    the subscription is `active` (`rds-events`). Produce one harmless event:
    reboot the instance while it holds no client data (about a minute of API
    downtime; the script never does this for you):
    `aws rds reboot-db-instance --db-instance-identifier water-management --region <region> --profile water-management`
    Within a few minutes a "DB instance restarted" email (an `availability`
    event) should arrive at `budget_alert_email`. Then run
    `./scripts/postapply-check.sh --profile water-management --var-file ../../infra-secrets/water-management/prod.tfvars.sops --rds-event-test`:
    `rds-delivery` compares the instance's subscribed events of the last 24
    hours (`rds describe-events`) with the topic's `NumberOfMessagesPublished`
    and `NumberOfNotificationsFailed`; events with nothing published FAIL (the
    policy is denying RDS). Alarms publish to the same topic, so a PASS is
    not proof on its own: the email is. No email: note it on #126 and widen
    the `aws:SourceArn` condition to the event subscription's ARN
    (`arn:aws:rds:<region>:<account>:es:water-management-db-events`) or drop it,
    keeping `aws:SourceAccount`, then apply and repeat.
10d. **The data mirror's ingest job** (issue #604; only once the job
    publishes `MirrorLagDays`, Round 2: its freshness alarms treat missing
    data as breaching and would fire daily before then). A backend release
    pushes the ingest image as `<version>-<sha12>` and leaves a notice naming
    the tag. **Set `ingest_image_tag` after the first image push**
    in `prod.tfvars.sops` (its User-Agent names `feeds_contact`, the one contact
    the fetcher uses too), then plan and apply (step 8): the function, its two daily schedules'
    targets and the `mirror-lag-*` alarms appear, and the rules switch to
    ENABLED. The ECR lifecycle policy never expires the tagged image, as for
    the renderer (10a). Runbook: [docs/deployment.md § The data
    mirror](../docs/deployment.md#the-data-mirror).

11. **Turn on Cost Anomaly Detection** (after the first apply; it needs ~10
    days of billing history before it flags anything, so nothing is lost by
    doing this in the first week or two). An account may hold only one
    AWS-services monitor, and AWS creates a default one for some new Cost
    Explorer users, so check first:
    `aws ce get-anomaly-monitors --region us-east-1 --profile water-management --query 'AnomalyMonitors[].[MonitorName,MonitorType,MonitorDimension,MonitorArn]'`.
    - **No `DIMENSIONAL` / `SERVICE` monitor listed:** set
      `cost_anomaly_threshold_usd = 10` in `prod.tfvars.sops`, then plan and apply
      (step 8). The plan adds `aws_ce_anomaly_monitor.services[0]` and its
      subscription to the us-east-1 alerts topic.
    - **One is listed:** set `cost_anomaly_threshold_usd = 10`, adopt it
      before planning:
      `cd ~/github/project-water-management/infra && AWS_PROFILE=water-management ./scripts/tf.sh import -var-file=../../infra-secrets/water-management/prod.tfvars.sops 'aws_ce_anomaly_monitor.services[0]' <MonitorArn>`,
      then plan. It should show the monitor renamed in place (to
      `water-management-services`) and the subscription added; if it shows
      the monitor replaced, stop and ask. AWS's default monitor may come with
      its own subscription (it emails the account's root address): list them
      with `aws ce get-anomaly-subscriptions --region us-east-1 --profile water-management --query 'AnomalySubscriptions[].[SubscriptionName,SubscriptionArn]'`,
      and delete the default one once ours is applied, if you don't want both
      (`aws ce delete-anomaly-subscription --subscription-arn <arn> --region us-east-1 --profile water-management`).
    - Either way, confirm afterwards: the first command lists one monitor,
      `water-management-services`.

12. **The map's data** (when a client deployment wants the basemap, relief,
    delineation or the land-cover and river proposals): upload the tiles to
    `tiles_bucket`, set the three `PUBLIC_TILES…` repository variables and
    release the web; set `delineation_dem = true` and apply once the DEM is
    up, and `dam_trace_water = true` once `water.pmtiles` is; and load the allowed reference datasets through `load-reference.yml`.
    The commands, the licence steps that come first and the cost bound are
    in [deployment.md § Map tiles and § Reference
    datasets](../docs/deployment.md#map-tiles).

### Rotating secrets

Every secret below reaches its Lambdas through their runtime secrets
(`secrets.tf`), written write-only: Terraform keeps no copy, so **it can't
tell that a sops value changed** by itself. `tf.sh` gives it the signal:
it sets `runtime_secret_version` from the sops file's `sops.lastmodified`
(`YYYYMMDDhhmmss`; plaintext metadata sops rewrites on every edit), so a sops
rotation is two steps: edit the value with sops, apply through `tf.sh`. The
new counter replaces every runtime secret's version, which changes
`RUNTIME_SECRET_VERSION` in each Lambda's configuration, so every running
instance is replaced by a cold start that reads the new value: there is no
separate restart step. A value changed by hand in the console is **not**
picked up (each Lambda reads the version Terraform pinned); change it at its
source and apply instead.

- **Forced rewrite of unchanged values:** add
  `-var runtime_secret_version=$(date -u +%Y%m%d%H%M%S)` to the apply (or
  export `TF_VAR_runtime_secret_version`, which `tf.sh` then leaves alone).
  The next plain run returns to `lastmodified` and rewrites once more.
- **Never set `runtime_secret_version` in `prod.tfvars.sops`** (or any var file):
  Terraform ranks var files above `tf.sh`'s value, so it would pin the
  counter and silently stop rotation. `tf.sh` refuses to run if one does.

The apply, for any of the sops keys:
`cd ~/github/project-water-management/infra && AWS_PROFILE=water-management ./scripts/tf.sh apply -var-file=../../infra-secrets/water-management/prod.tfvars.sops`

- **`db_app_password`:** edit it with sops, apply, and invoke the migrate Lambda straight away. The API fails DB logins
  until you do:
  `aws lambda invoke --function-name water-management-migrate --cli-binary-format raw-in-base64-out --payload '{}' --cli-read-timeout 920 --region <region> --profile water-management /dev/stdout`
- **`auth_jwt_secret`:** edit it with sops, apply. Everyone is signed out.
- **`app_encryption_key`** (two-step sign-in's TOTP secrets, the API only):
  only if it leaked, since a new key can't open the stored secrets: edit it
  with sops, apply, then clear `user_totp` and `user_recovery_code` and ask
  everyone who had two-step sign-in to set it up again (docs/deployment.md
  § Runbooks 15).
- **`alerts_token_secret`** (WP-2.13, the worker only): only if it leaked,
  since every unsubscribe link in alert emails already sent stops working
  ("Manage your alerts" still does). Edit it with sops, apply. The alert kill switch is
  `alerts_enabled = false` (docs/deployment.md § Runbooks, alert storm).
- **CloudFront shared secret** (not in sops: replacing it rewrites the runtime
  secrets in the same apply, `replace_triggered_by` in `secrets.tf`):
  `cd ~/github/project-water-management/infra && AWS_PROFILE=water-management ./scripts/tf.sh apply -var-file=../../infra-secrets/water-management/prod.tfvars.sops -replace=random_password.cloudfront_shared_secret`
  (a few seconds of 403s while CloudFront and Lambda converge).
- **`cloudfront_private_key`** (report download links, the API only): an
  RSA key pair the operator generates; the public half is
  `report_download_public_keys` in `prod.tfvars.sops`. Rotate with two keys
  overlapping (add the new public key and apply; put the new private key in
  sops and point `report_download_signing_key` at it, apply; drop the old
  public key, apply), so no valid link fails. The API refuses to start if
  the sops key and the signing public key aren't a pair. Commands and
  details: docs/deployment.md § The report-download signing key.
- **RDS master:** RDS rotates it automatically. Nothing reads it except the
  migrate Lambda, which fetches it on every run.

### Database access and recovery

- There is **no interactive access path** by design: no bastion, no public
  endpoint. Schema changes go through migrations. For a one-off
  investigation, the least-effort option is a temporary SSM-managed EC2
  instance in a private subnet. That needs the `ssm`, `ssmmessages` and `ec2messages`
  endpoints (~$22/month while they exist), so remove them afterwards. The
  operator's routine owner writes don't need one: staff grants, the billing
  report and the authority confirmation are named actions on the migrate
  Lambda (`billing-admin.yml`, docs/deployment.md § Owner actions), and the
  read-only checks answer fixed questions; the instance is for anything else.
- **Point-in-time restore** creates a *new* instance, and by default puts it
  in the default subnet group, security group and parameter group with no
  deletion protection. Use `scripts/restore-db.sh` (dry run by default,
  `--execute` to run): it restores into this stack's groups (read from the
  `db_*` outputs), turns RDS-managed master credentials back on (a PostgreSQL
  restore drops them: new secret, new ARN), checks the copy, swaps
  identifiers (old → `water-management-old-<ts>`), and moves
  `aws_db_instance.main` in state with `state rm` + `import`, since the
  provider tracks the instance by `DbiResourceId` and a swap alone would
  leave state on the old one. It plans but never applies or deletes. RPO is
  ~5 minutes. The runbook, the sources and the rehearse-once checklist:
  [docs/deployment.md § Restoring the database](../docs/deployment.md#restoring-the-database).

## Logs

Every Lambda logs in Lambda's JSON format (`lambda.tf`,
`local.lambda_logging`, pinned by `tests/logging.tftest.hcl`):

- **System logs at `WARN`.** The platform's `START` / `END` / `REPORT`
  lines are INFO, three per invocation and so three per API request; only
  the platform's warnings and errors (init failure, timeout, out of memory)
  are kept. Duration, errors and throttles still come from the Lambda
  metrics, which don't depend on these lines.
- **Application logs from `INFO`.** The alarm lines are WARN or ERROR, but
  the worker's embedded metrics (`OldestDueJobAgeSeconds`, the alert-mail
  counts behind `jobs_backlog` and the alert-storm alarm) are bare stdout
  lines Lambda records as INFO. Raising the level would drop them silently.
- **The shape the filters read.** Each console call becomes
  `{"timestamp","level","requestId","message"}`, and a call with one object
  argument puts that object under `message` as nested JSON (a JSON *string*
  would stay an opaque string). The backend logs its events that way off
  `backend/src/logging/logEvent.ts` (a JSON string per line off Lambda), so
  every log metric filter matches `{ $.message.event = "…" }` and Logs
  Insights queries read `message.event`, `message.route` and so on. The
  worker's EMF line goes straight to stdout (`emitMetricLine`), because
  CloudWatch reads EMF only from a top-level `_aws` key.

## Validating locally

No AWS credentials are needed:

`cd ~/github/project-water-management && pnpm check:infra`

That is `bin/check-infra.sh`: `terraform fmt -check -recursive`,
`init -backend=false`, `validate`, and `terraform test`. CI runs the same
script (`ci.yml` job `terraform`, which calls `terraform.yml`; part of the
`CI gate`), plus an advisory Trivy IaC scan. CI never plans against the real account;
[docs/deployment.md § 4](../docs/deployment.md#4-cicd) says why.

The script never runs Terraform in `infra/` itself: it copies the files git
would commit (tracked and untracked, less gitignored ones such as
`terraform.tfvars`, `backend.config`, state and any `*_override.tf`) to a
private temporary directory and runs there. Terraform 1.15's `validate`
checks the S3 backend's required `bucket`, so the copy gets a local-backend
`backend_override.tf`; in `infra/` such an override would silently win over
`-backend-config=backend.config` on the next real `terraform init` and send
state to a local file, and a killed run (SIGKILL can't be trapped) used to
leave one behind. Now there is nothing in `infra/` to leave, so parallel
sessions and worktrees can run `check:infra` at once without racing on the
override or `.terraform/`. Providers come from a shared plugin cache
(`TF_PLUGIN_CACHE_DIR`, default `~/.terraform.d/plugin-cache`; `init` holds a
`flock` on it where `flock` exists), so only the first run downloads them. A
local-backend override in `infra/` identical to the one older versions wrote
makes the script stop and ask you to delete it. If you create an override
by hand, delete it before any real `terraform init
-backend-config=backend.config`. `CHECK_INFRA_KEEP=1` keeps the copy and
prints its path; arguments go to `terraform test`
(`pnpm check:infra -filter=tests/logging.tftest.hcl` runs one file). With no arguments the
test files run in parallel, each in its own copy of the checked tree, `CHECK_INFRA_JOBS` at a
time (default: the CPUs), longest first; each file's output prints in name order and the run
fails when any file does. One file at a time the suite outgrew CI's 10-minute job (2026-10-31:
about 590 s, the single `guardrails.tftest.hcl` alone 240 s). In parallel that one file was still
the long pole (2026-11-27: 248 s of a 4-minute run at four jobs on a 20-core laptop, 7 to 10 minutes
in CI), so the guardrails are split by topic into `guardrails_*.tftest.hcl`; keep each file
under about 30 plan runs, and start a new file rather than grow one past the others. Split, the
same laptop takes 3.5 minutes at four jobs, no guardrails file past 90 s, but pinned to four CPUs
(CI's runner) it still takes 8 minutes: the suite is bound by its total CPU (about 33
CPU-minutes, every run a full plan of the root module), not by one file. So CI
(`.github/workflows/terraform.yml`) splits the files across 4 runners: `CHECK_INFRA_SHARD=k/4
bin/check-infra.sh` runs fmt, validate and shard k's files only, packed longest first by
`infra/scripts/terraform-shards.mjs` from the CPU seconds each file took
(`infra/tests/shard-weights.json`, measured four at a time on four CPUs; a new file weighs its
size until measured), about 8 CPU-minutes a shard, and the `fmt, validate, test (mocked
providers)` job fans the shards in, red when any shard failed, was cancelled or skipped. Re-measure
the weights when a file grows a lot (the time of each file, as `/usr/bin/time -f %U terraform
test -filter=<file>` reports it, four at a time), and add a runner to the matrix when a shard
nears 10 CPU-minutes; `terraform-shards.test.mjs` fails when one shard outweighs the mean by a
quarter. `pnpm test:guards` tests the script against a fake
`terraform` (`infra/scripts/check-infra.test.mjs`).

The test suite (`tests/*.tftest.hcl`: the `guardrails_*.tftest.hcl` files, plus `observability.tftest.hcl`
for the failures that don't fail a Lambda: every DLQ's new-arrival alarm, the
`feed_fetch_failed` and `report_render_failed` log metric filters on the
fetcher's and renderer's log groups and their alarms, the fetch-requests and
render-requests message-age alarms (the latter present before the renderer
exists) and the fetcher and renderer throttle alarms, and the other files
in the table above) plans against mocked providers
and pins: Lambda runtime/memory/timeout/concurrency and env; RDS durability
and privacy; the single-origin CloudFront wiring; WAF attached; S3 private
(public-access block, OAC-only policy, ACLs off); TLS minimums; both
security-headers policies and the CSP directives; SES identity, DKIM (global
and regional DKIM domains), MAIL FROM, DMARC, TLS-required configuration set,
the least-privilege `ses:SendEmail` policy and the VPC endpoint; the
background-job stack (queue SSE, the DLQ after 5 receives, visibility ≥ 6×
the worker timeout, the worker's runtime / size / concurrency / VPC / env and
no owner credentials, the 5-minute tick, its invoke permission and its
zero-retry, 300-second-maximum-age delivery (EventBridge target and Lambda
async config), the SQS
event source, the SQS endpoint's policy naming only the two roles and
three queues (the API to jobs, the worker to fetch-requests and
render-requests), `SendMessage` only, one per statement, and the deploy role's right to update the worker); the data-feed
stack (both queues' SSE, DLQs and visibility; the fetcher outside the VPC, its
size and concurrency, an environment with no database URL, a role on the two
feed queues only; the worker's `FEED_FETCHER=sqs` and its event source;
`FEED_SOURCE=live` on the API and the worker, so both read the `chc` CHIRPS
cell cache the fetcher's answers fill; the
API kept to the jobs queue through the endpoint; the deploy role's right to
update the fetcher); every alarm
wired to SNS, including the `self_check_failed` log metric filters (pattern
and metric name, on both the API and worker log groups) and its alarm, and
the `mail_send_failed` filters (both log groups) and alarm, the
`run_stamp_drift` filters (both log groups) and alarm, and the
`unhandled_error` filter (the API's log group, the API's unhandled 500s the
Lambda `Errors` metric can't see) and alarm, the `client_error` filter (the
API's log group, a page crash the browser reported) and alarm, and the `login_failed` filter
(the API's log group: failed credential checks across all accounts, which the
per-address lockout can't sum) and its alarm (more than 30 in one 15-minute
period by default); the us-east-1 alarms
(`cloudfront-5xx`, `cloudfront-requests`, `waf-blocked-requests`) wired to the
us-east-1 topic, with the request-flood alarm's metric, dimensions and 5,000
threshold and the WAF alarm's `BlockedRequests` on the ACL's metric name with
`Rule = ALL`, over 100 in 3 of 3 periods; the SES send
policy (`identity/*` in this account and region + the configuration set,
single statement, `ses:FromAddress` pinned); the RDS parameter group logging
no bind values (`log_parameter_max_length(_on_error) = 0`), TLS forced and
`log_statement = none`; the worker heartbeat (< 1 invocation in
15 minutes, missing data breaching) and the tick rule's `FailedInvocations`
alarm; the budgets (monthly $110 with FORECASTED 100% / ACTUAL 80% / ACTUAL
100%, the derived $9 daily ACTUAL 100%, all to the us-east-1 topic), the
Cost Anomaly Detection monitor and subscription (off by default,
`anomaly_detection_off_by_default`; on at a threshold, `anomaly_detection_on`), and both alert topics'
policies (one service per statement, each pinned by `aws:SourceAccount`,
CloudWatch and Budgets also by `aws:SourceArn`), with runs for the derived
and explicit daily amounts and for switching each off, and five negative runs
(a daily amount not below the monthly, a daily budget with no monthly, and a
negative daily, monthly or anomaly threshold); the deploy policy having no
wildcards; and the
deploy role's trust postcondition, with negative runs for a branch subject, a
`StringLike` wildcard and another repo (and a positive run for GitHub's
immutable-claims subject). Three more negative runs check that a short
`auth_jwt_secret`, a non-alphanumeric `db_app_password` and an invalid
`dmarc_policy` fail the plan, and one that a `jobs_backlog_alarm_seconds`
below two ticks does; two more refuse a `cloudfront_requests_alarm_per_5min`
outside 1,000–20,000, and two a `login_failed_alarm_per_15min` outside
10–300 (below 10 one person locking themselves out pages; above 300 one IP at
the WAF's auth limit stays unseen). Another six refuse an alert mailbox nobody reads:
`budget_alert_email` is required, and an empty, malformed or reserved
address fails the plan (example.com/.org/.net and their subdomains, and the
`.example`, `.test`, `.invalid` and `.localhost` TLDs of RFC 2606 / RFC 6761,
in any case); `dmarc_report_email` may be empty but is held to the same rule
when set. A positive control (`accepts_real_alert_mailboxes`) accepts a
domain that only contains "example". The suite's own address is at the
site's domain, since the rule refuses every reserved one. Five refuse a
`feeds_contact` CHC couldn't write to: empty, malformed, reserved, a
template's (`you@…`), or with characters that would break out of the user
agent (`data_feeds` checks it reaches the fetcher as `FEEDS_CONTACT`, and
that `fetch-requests` and its DLQ are FIFO). Six more refuse an unreserved (`-1`) concurrency on each
Lambda and a worker cap below the sum of its SQS triggers'
`maximum_concurrency`; two refuse an API or worker cap whose cap × pool sum
passes 70 database connections (§ Connections), with 26 accepted as the
positive control; `worker_sqs_triggers` pins that sum against the planned
mappings, `ReportBatchItemFailures` on every worker trigger and the worker
throttles alarm; and `waf_auth_rule_matches_decoded_path` pins the auth rate
limit's `URL_DECODE` → `NORMALIZE_PATH` → `LOWERCASE` transformations (so
`/api/%61uth/login` can't slip past it); `waf_rate_rules_scope` pins the API
rule to `/api/` (same transformations), the unscoped site-wide backstop, the
three limits and their order, and `rejects_site_rate_limit_below_the_api_limit`
the variables' ordering. `signin_captcha` pins the sign-in
CAPTCHA: the rule order (auth block, CAPTCHA, API, site-wide), its `CAPTCHA`
action, the 300 s immunity, the 20-per-5-minute per-IP limit below the
block's, the scope (`POST` and exactly `/api/auth/login`, same three
transformations), the API key's CloudFront scope and site-only token domain,
and a CSP with no WAF origin (but `media-src 'self' data:`) and an empty
script URL until the integration URL is set;
`signin_captcha_with_integration_url` checks that `script-src` and
`connect-src` then add exactly the two SDK origins (no wildcard,
`unsafe-eval` or `blob:`) and the script URL is its `jsapi.js`;
`signin_captcha_count_mode` checks the COUNT switch-off; and four more refuse
a limit of 100 or 9, an action other than CAPTCHA/COUNT and a wildcard
integration URL. The `network` run pins the
private-only VPC: no internet, egress-only or NAT gateway, Elastic IP,
`aws_route`, VPN, peering or transit attachment anywhere in the module, no
`0.0.0.0/0` or `::/0` string, no inline route on the private route table
(both subnets associated with it) and no public IPs on launch; security-group
rules that reference security groups only (no CIDR, prefix list, inline block
or `aws_security_group_rule`) and form exactly the expected graph, ingress and
egress, ports included (read from the source, since a test can't enumerate
resources); the DB in its own group, reachable on 5432 only from the API,
migrate and worker Lambda groups; each in-VPC Lambda in its own group and the
fetcher outside the VPC (the renderer's no-VPC pin is in its reports run);
the Function URL's `NONE` auth type with `InvokeFunction` allowed only via the
URL; and every security group's description, verbatim and within AWS's
character set, because changing one replaces the group.

`tests/data.tftest.hcl` (same mocks) pins the data-protection controls: the
parameter group's `rds.force_ssl = 1`, `log_statement = none`, slow-statement
logging, no bind values and the idle-in-transaction timeout (20 minutes,
above every database Lambda's timeout, applied immediately); `delete_automated_backups = false`,
`copy_tags_to_snapshot`, the final snapshot's `random_id` suffix (never a
fixed name or `timestamp()`) and `prevent_destroy` on the instance (read from
the source); the event subscription's topic, source and categories and the
topic statement letting `events.rds.amazonaws.com` publish for this instance
only; the CPU-credit alarm's Unlimited-mode description and the
`CPUSurplusCreditsCharged` alarm; and the frontend bucket's
`DenyInsecureTransport` statement (`s3:*` on the bucket and its objects, every
principal, `aws:SecureTransport = false`).

Terraform is pinned in `.terraform-version` (tfenv) and providers are pinned in
the committed `.terraform.lock.hcl` (linux_amd64, linux_arm64, darwin_arm64).

## Tearing down

The database has two guards, both to be lifted on purpose, in this order:

1. In `rds.tf`, set `deletion_protection = false` **and** change the
   instance's `lifecycle { prevent_destroy = true }` to `false`, then apply
   (the plan shows only the deletion-protection change; `prevent_destroy` is
   Terraform-side). With `prevent_destroy` still `true`, `terraform destroy`
   fails at plan time, before touching anything; the `data` test run pins it,
   so don't commit the edit. With `rds_customer_managed_key` on, also set
   the key's `prevent_destroy` in `kms.tf` to `false`. The destroy then
   schedules the key for deletion after its 30-day window, and **the final
   snapshot below is encrypted with that key**: restore or copy it under
   another key within the window, or cancel the deletion
   (`aws kms cancel-key-deletion`), if it must stay usable.
2. `terraform destroy`. It leaves a final snapshot
   `water-management-final-<8 hex>`: the suffix is a `random_id` made with the
   stack, so a stack rebuilt later gets a new one and its own teardown doesn't
   collide with this snapshot (RDS refuses an existing name). Find it with
   `aws rds describe-db-snapshots --snapshot-type manual --query "DBSnapshots[?starts_with(DBSnapshotIdentifier, 'water-management-final-')]"`.
3. The retained automated backups (`delete_automated_backups = false`) expire
   with the retention period, but the final snapshot is a manual snapshot and
   is kept until someone deletes it. It holds personal information, and the
   privacy notice (§ 7) and the operator agreement (10.2) promise it is kept
   for **90 days after the shutdown notice**, so an organisation can ask for
   its projects back, and then deleted (provisional position, pre-counsel
   research, 2026-10-01). Put the delete-by date in the operator log when
   the notice goes out, delete it on that date
   (`aws rds delete-db-snapshot --db-snapshot-identifier …`), and record
   that it was done.

The tfstate bucket, the KMS key, the child zone and the deploy role belong to
the bootstrap and survive.
