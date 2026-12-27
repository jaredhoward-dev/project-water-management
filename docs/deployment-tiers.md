# Deployment tiers and monthly cost

> **Status:** production runs the **minimal** tier (deployed 2026-10-05). This page compares two ways to run the
> Terraform in `infra/`: a **minimal** production deployment and a **full**
> (highly available) one. Both use the same code and the same Terraform; only
> `terraform.tfvars` changes. The step-by-step procedure is in
> [deployment.md](./deployment.md), the line-item breakdown in
> [infra/README.md § Cost](../infra/README.md#cost).

Prices are AWS on-demand list prices from the AWS Price List API, checked
on 2026-10-04 (CloudWatch's and the interface endpoints' on 2026-12-26), before tax, for idle to light use (a handful of catchments,
tens of users). The fixed lines (RDS instance and storage, interface
endpoints, WAF, alarms, custom metrics, KMS, Secrets Manager, Route 53) are
list price times 730 hours; the usage lines (SQS polling, logs, ECR, S3, Lambda) are
estimates, marked ~. Check them in the
[AWS Pricing Calculator](https://calculator.aws/) before you commit.

The two cost tables below ([§ Minimal deployment](#minimal-deployment),
[§ Full deployment](#full-deployment)) are the one place a tier's total is
worked out: each Total row is the sum of the line items above it, rounded
to the dollar, and every other statement of a total or an idle cost (the
summary here, [deployment.md](./deployment.md),
[infra/README.md](../infra/README.md), the Terraform variable descriptions
and comments) repeats those figures. Change a line item and the
`scripts/guards/tier_totals.mjs` guard (`pnpm test:guards`, and CI's
`claude-tooling` job on a docs-only PR) fails until the Total rows and each
of those places follow. The same guard checks what the totals are made of:
each line item that is a quantity times a rate against the rate table below,
the assistant's fixed cost ([§ The assistant](#the-assistant)) against its
parts and against infra/README.md, the alarm counts
([§ The alarms](#the-alarms)) against the Terraform, the custom metrics
([§ Custom metrics and logs](#custom-metrics-and-logs)) against the
Terraform and the worker's code, infra/README.md's us-east-1 table (its own
sum, and each group of its rows against the line item here that they
split), and that the budget suggested with the assistant on is the same
wherever it is stated.

The rates that set the bill, as AWS lists them (by the hour, or by the
month where AWS bills by the month):

| Rate | us-east-1 | af-south-1 |
| --- | --- | --- |
| RDS `db.t4g.micro`, an hour, single-AZ / Multi-AZ | $0.016 / $0.032 | $0.021 / $0.041 |
| RDS `db.t4g.small`, an hour, single-AZ / Multi-AZ | $0.032 / $0.065 | $0.041 / $0.082 |
| RDS gp3, a GiB a month, single-AZ / Multi-AZ | $0.115 / $0.23 | $0.151 / $0.302 |
| Interface endpoint, an hour per AZ | $0.01 | $0.01309 |
| CloudWatch alarm (standard), a month | $0.10 | $0.10 |
| CloudWatch custom metric, a month (first 10,000) | $0.30 | $0.30 |
| Secrets Manager secret, a month | $0.40 | $0.40 |

**How a line item follows from a rate.** A line item that is a quantity
times one of these rates is worked out from the rate as written here, never
from a rounded monthly figure, and rounded once, to the cent, at the end: an
hourly rate × 730 hours × how many (instances, or endpoints × AZs), a
monthly rate × how many (GiB, alarms, custom metrics, secrets). So a `db.t4g.micro` is
$0.016 × 730 = $11.68 a month in us-east-1 and $0.021 × 730 = $15.33 in
af-south-1 ($23.36 and $29.93 Multi-AZ; a `db.t4g.small` $23.36 and $29.93,
$47.45 and $59.86 Multi-AZ), and four endpoints in af-south-1 are
$0.01309 × 730 × 4 = $38.2228, so $38.22, not four times the rounded $9.56
($38.24). The guard recomputes each such line item, and the parts of the
assistant's fixed cost, from this table.

### Interface endpoint price

This is the one place the price is worked out; every other mention in
`docs/` and `infra/` quotes these two figures. An interface endpoint bills
by the hour for each AZ it has a network interface in, plus $0.01 per GB it
carries (both regions):

| | Hourly, per endpoint per AZ | × 730 h = a month |
| --- | --- | --- |
| af-south-1 (production; `AFS1-VpcEndpoint-Hours`) | $0.01309 | **$9.56** |
| us-east-1 (`USE1-VpcEndpoint-Hours`) | $0.01 | **$7.30** |

Read on 2026-12-26 from the AWS Price List API's AmazonVPC offer files
(publication 2026-12-14), for
[af-south-1](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonVPC/current/af-south-1/index.json)
and
[us-east-1](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonVPC/current/us-east-1/index.json);
AWS's own page for it is
[AWS PrivateLink pricing](https://aws.amazon.com/privatelink/pricing/).
Each endpoint sits in the first `<name>_endpoint_az_count` private subnets
(default 1, at most 2), so the minimal tier's four endpoints are 4 × 1 AZ
($38.22 in af-south-1, $29.20 in us-east-1) and the full tier's 4 × 2 AZs
($76.45, $58.40). The hours are 730 (8,760 / 12), as for every fixed line
here: a 30-day month's 720 h gives $9.42 in af-south-1, which some notes
rounded to "about $9.40", and a 31-day month's 744 h gives $9.74. The
`scripts/guards/endpoint_price.mjs` guard fails `pnpm test:guards` when a
monthly endpoint price in these files is neither figure.

## Summary

| | Minimal | Full |
| --- | --- | --- |
| **af-south-1** (the decided region) | **≈ $82 / month** | **≈ $171 / month** |
| **us-east-1** (only with `data_outside_south_africa`) | **≈ $69 / month** | **≈ $138 / month** |
| Features | All of them | All of them |
| Database | 1 instance, 1 AZ, `db.t4g.micro` | Multi-AZ standby, `db.t4g.small` |
| VPC interface endpoints (Secrets Manager, SES, SQS, S3) | 1 AZ each | 2 AZs each |
| Backups / PITR | 7 days | 14 days |
| Database failure | ~10 min recovery, by AWS, on a new host | ~1–2 min automatic failover |
| AZ outage | API down until the AZ recovers | API keeps serving |
| Suggested `budget_monthly_usd` (its ACTUAL 80% alert above the idle; daily budget derived: `ceil(× 2.25 / 30)`) | 110 (af-south-1, the default) / 85 (us-east-1): $9 / $7 a day | 220 (af-south-1) / 180 (us-east-1): $17 / $14 a day |
| The AI assistant (`assistant_enabled`, off by default; [§ The assistant](#the-assistant)) | + ≈ $11.36 fixed in af-south-1 + model spend (billed by Anthropic, capped by the workspace's spend limit); suggested budget with it: 125 | + ≈ $20.91 fixed in af-south-1 (endpoint in 2 AZs) + model spend; suggested budget with it: 245 |

**Recommendation:** start on **minimal** in af-south-1. It is a complete,
secure production deployment, not a demo: every feature, WAF, private
database, encryption, backups and alarms. Move to full when the client
depends on the tool day to day (WUA operations, alert emails farmers act on)
and a ~10-minute outage is no longer acceptable. Moving is a tfvars change
and an apply; the Multi-AZ switch causes no downtime, the instance-class
change a few minutes' reboot (do it in a quiet window).

Why the tiers don't differ in features: the optional parts are cheap. The
data feeds add ≈ $1.00 a month ([deployment.md § Data
feeds](./deployment.md#data-feeds)) and server-side PDF reports ≈ $1.30–1.50
([deployment.md § Reports](./deployment.md#reports)), us-east-1. Almost the whole bill
is the database and the four VPC endpoints, which is where the tiers
differ.

## Minimal deployment

What you get: the whole target setup in
[deployment.md § Target setup](./deployment.md#target-setup), on the
Terraform defaults.

- CloudFront + WAF + S3 frontend, the API Lambda behind CloudFront, and the
  migrate Lambda the deploys and reference loads invoke.
- The private S3 buckets: report PDFs (7 days), issued evidence packs
  (Object Lock, 10 years), the map's tiles and the reference datasets.
- RDS PostgreSQL 17 `db.t4g.micro`, single-AZ, private subnets, encrypted,
  7-day backups with point-in-time recovery, deletion protection.
- Worker, fetcher and report-renderer Lambdas (the renderer once
  `renderer_image_tag` is set), the six SQS queues and their DLQs, the
  5-minute EventBridge tick.
- The data mirror (issue #604, `infra/ingest.tf`): its private, versioned
  bucket and the mirror ingest Lambda (once `ingest_image_tag` is set) with
  its daily schedules (CHIRPS; ERA5-Land, IMERG, ECMWF, AgERA5 and NASA
  POWER each off until its variable turns it on) and DLQ; under $1/month
  ([deployment.md § The data mirror](./deployment.md#the-data-mirror)).
- SES for account, alert and report email.
- One ENI each for the Secrets Manager, SES, SQS and S3 interface endpoints
  (`*_endpoint_az_count = 1`).
- Monthly and daily budgets, Cost Anomaly Detection (off until turned on
  after the first apply) and the CloudWatch alarms, mailed to `budget_alert_email` ([deployment.md § Budget
  alerts](./deployment.md#budget-alerts)).

`terraform.tfvars` (on top of the required values in
`infra/terraform.tfvars.example`):

```hcl
aws_region         = "af-south-1"
budget_monthly_usd = 110  # the default; 85 in us-east-1
# Everything else on defaults. Set renderer_image_tag after the first
# backend deploy (deployment.md § Reports), and ingest_image_tag once the
# mirror ingest job publishes its lag (deployment.md § The data mirror).
```

Cost:

| Item | af-south-1 | us-east-1 |
| --- | --- | --- |
| RDS `db.t4g.micro` single-AZ | 15.33 | 11.68 |
| RDS gp3 storage, 20 GiB | 3.02 | 2.30 |
| 4 interface endpoints × 1 AZ (Secrets Manager, SES, SQS, S3; S3's also $0.01/GB processed for the DEM, water and reference reads) | 38.22 | 29.20 |
| WAF (ACL + 6 rules; billed globally) | 11.00 | 11.00 |
| CloudWatch: 50 alarms (47 until the renderer exists; counted in [§ The alarms](#the-alarms)) | 5.00 | 5.00 |
| CloudWatch: 12 custom metrics that report every hour ([§ Custom metrics and logs](#custom-metrics-and-logs)) | 3.60 | 3.60 |
| CloudWatch Logs: the Lambdas' logs and the RDS log export, ~0.1 GB | ~0.07 | ~0.05 |
| 2 KMS keys (sops; the database's, `rds_customer_managed_key`), Route 53 zone, 4 Secrets Manager secrets (the RDS master + 3 runtime secrets) | 4.10 | 4.10 |
| SQS polling by the six event sources (~2.9 M receives past the free tier), ECR images, S3 (incl. the tiles and reference buckets, ~$0.10, and the data mirror's ~6 GB, ~$0.20–0.30), SES, Lambda (the migrate Lambda's 3008 MB is billed only while it migrates or loads), CloudFront | ~1.90 | ~1.60 |
| **Total** | **≈ $82** | **≈ $69** |
| *With the assistant:* the Lambda interface endpoint to the model proxy × 1 AZ, 2 runtime secrets (the assistant's and the proxy's), 10 alarms ([§ The assistant](#the-assistant) has the arithmetic) | + ≈ 11.36 (9.56 + 0.80 + 1.00) | + ≈ 9.10 (7.30 + 0.80 + 1.00) |
| *Total with the assistant*, before model spend | **≈ $94** | **≈ $78** |

The line-by-line us-east-1 breakdown is
[infra/README.md § Cost](../infra/README.md#cost).

What you accept:

- **A database failure is an outage.** RDS replaces a failed single-AZ
  instance itself, typically in about 10 minutes; the site and API are down
  meanwhile. Data is safe (backups + point-in-time recovery).
- **An AZ outage takes the API down.** The database lives in one AZ. The
  endpoints each have one ENI: if that AZ fails, email sends and job
  wake-ups fail (the 5-minute tick still runs queued jobs), and a new API or
  worker instance can't start, since it reads its runtime secret through the
  Secrets Manager endpoint at cold start (warm instances carry on). The S3
  endpoint's calls fail too: issuing an evidence pack, delineation, tracing
  a dam and reference loads.
- **A `db.t4g.micro` has 1 GiB of RAM.** Ample for a few catchments and a
  handful of concurrent users; the `rds-cpu`, `rds-cpu-credits` and
  `rds-freeable-memory` alarms say when it isn't.

## Full deployment

Same stack, with the single points of failure removed and more headroom.

```hcl
aws_region         = "af-south-1"
budget_monthly_usd = 220  # 180 in us-east-1

db_instance_class        = "db.t4g.small"  # 2 GiB RAM
db_multi_az              = true            # synchronous standby in the 2nd AZ
db_backup_retention_days = 14

secretsmanager_endpoint_az_count = 2
ses_endpoint_az_count            = 2
sqs_endpoint_az_count            = 2
s3_endpoint_az_count             = 2
```

(`infra/tests/guardrails_edge.tftest.hcl` run `full_tier` plans exactly this.)

Cost:

| Item | af-south-1 | us-east-1 |
| --- | --- | --- |
| RDS `db.t4g.small` Multi-AZ (730 h × $0.082 / $0.065) | 59.86 | 47.45 |
| RDS gp3 storage, 20 GiB, Multi-AZ | 6.04 | 4.60 |
| Backups beyond the free allowance (14 days) | ~1.20 | ~1.00 |
| 4 interface endpoints × 2 AZs | 76.45 | 58.40 |
| WAF (ACL + 6 rules + requests) | ~11.60 | ~11.60 |
| CloudWatch: 50 alarms | 5.00 | 5.00 |
| CloudWatch: 12 custom metrics that report every hour | 3.60 | 3.60 |
| CloudWatch Logs: the Lambdas' logs and the RDS log export, ~0.1 GB | ~0.07 | ~0.05 |
| 2 KMS keys (sops; the database's, `rds_customer_managed_key`), Route 53 zone, 4 Secrets Manager secrets (the RDS master + 3 runtime secrets) | 4.10 | 4.10 |
| SQS polling, ECR image, S3 (incl. the map tiles and reference buckets, ~$0.10), SES, Lambda, CloudFront | ~3.00 | ~2.50 |
| **Total** | **≈ $171** | **≈ $138** |
| *With the assistant:* the Lambda interface endpoint × 2 AZs (`lambda_endpoint_az_count = 2`), 2 runtime secrets, 10 alarms | + ≈ 20.91 (19.11 + 0.80 + 1.00) | + ≈ 16.40 (14.60 + 0.80 + 1.00) |
| *Total with the assistant*, before model spend | **≈ $192** | **≈ $155** |

What it buys:

- Automatic database failover in 1–2 minutes, and patching with a short
  failover instead of a longer restart.
- The API, email and job wake-ups survive the loss of one AZ.
- Twice the database memory, for more catchments and concurrent model runs.
- Two weeks to notice and recover from bad data (PITR).

### Mixing and matching

Each upgrade is independent. Monthly deltas over minimal, us-east-1
(af-south-1 about +25–30%):

| Change | Delta | Buys |
| --- | --- | --- |
| `db_multi_az = true` (on micro) | +$14 | DB failover, AZ resilience for the data |
| `db_instance_class = "db.t4g.small"` (single-AZ) | +$11.68 | 2 GiB RAM |
| Both of the above | +$38 | |
| Each endpoint to 2 AZs (`secretsmanager_`, `ses_`, `sqs_`, `s3_endpoint_az_count`) | +$7.30 each (+$29.20 for all four); af-south-1 +$9.56 each (+$38.22) | Cold starts, email, job wake-ups, pack bundles, delineation and reference loads survive an AZ loss |
| `db_backup_retention_days = 14` | ~+$1 | Longer PITR window |
| `db_max_allocated_storage_gb` | Only billed when used ($0.115/GiB, ×2 Multi-AZ) | Headroom |

If you do only one: **`db_multi_az`**. The database is the only component
whose failure loses the whole app for minutes; everything else is either
serverless (multi-AZ already) or degrades gracefully.

Once the full tier has run stably for a few months, a 1-year RDS reserved
instance cuts the database line by roughly a third.

## The assistant

The AI assistant (issue #610, [deployment.md § The
assistant](./deployment.md#the-assistant)) is off on both tiers until
`assistant_enabled = true`.

**Its fixed monthly cost** is worked out here and nowhere else;
[infra/README.md § Cost](../infra/README.md#cost), the Terraform
descriptions and the tables above repeat these figures. It is what
`assistant_enabled` adds that bills whether or not anyone chats, at the
rates in the table at the top of this page:

| What the Terraform adds | Minimal, af-south-1 | Minimal, us-east-1 | Full, af-south-1 | Full, us-east-1 |
| --- | --- | --- | --- | --- |
| The `lambda` interface endpoint (`assistant.tf`), hourly rate × 730 × `lambda_endpoint_az_count` (1 minimal, 2 full) | 9.56 | 7.30 | 19.11 | 14.60 |
| 2 runtime secrets, the assistant's and the model proxy's (`secrets.tf`), × $0.40 | 0.80 | 0.80 | 0.80 | 0.80 |
| 10 alarms (`alarms.tf`, listed in [§ The alarms](#the-alarms)), × $0.10 | 1.00 | 1.00 | 1.00 | 1.00 |
| **Fixed cost** | **≈ $11.36** | **≈ $9.10** | **≈ $20.91** | **≈ $16.40** |

Left out because they have no fixed price: the two Lambdas (the assistant's
and the proxy's) and their two log groups, which cost only while a turn
runs, and the 5 custom metrics that only its log group feeds, which bill
only for the hours it logs in ([§ Custom metrics and
logs](#custom-metrics-and-logs): at most $1.50 a month between them). The alarm count
is the same on both tiers: it follows `alarm_tier` (`"full"` by default on both; `"essential"` drops the
assistant's p95 duration alarm, 9 alarms and $0.10 less). Nearly all of the
figure is the endpoint; the full tier's second ENI only keeps the chat up
through one AZ's outage, so `lambda_endpoint_az_count = 1` is a fair saving
even there.

The model's
spend comes on top, billed by Anthropic to the `icwbt` workspace, not on
the AWS bill: Claude Sonnet 5.5 costs $2.00 per million input and $10.00
per million output tokens at the API's default global routing (1.1 × for
US-only; [Pricing](https://platform.claude.com/docs/en/about-claude/pricing),
read 2026-12-01), about $0.10 a typical turn. The app caps
it per project, per person and deployment-wide in weighted tokens (input +
5 × output), the deployment-wide cap derived from
`assistant_budget_monthly_usd` ($100: issue #641's $30 Free pool + $15 a
paid seat + a margin), so the month's model spend stays near that figure;
`assistant-tokens-hourly` alarms within the hour, and the workspace's
monthly spend limit at Anthropic is the hard stop.

**The budget with the assistant on.** The default `budget_monthly_usd` is
110 and its ACTUAL 80% alert fires at $88. The minimal tier's idle in
af-south-1 is ≈ $82 without the assistant and ≈ $94 with it: on the default
the idle then sits $6 over that line, and the alert would mail every month.
The suggestion, which is the owner's to set, is the tier's budget plus the
assistant's fixed cost, rounded up to the next 5. These suggestions were set
before the custom metrics were priced (2026-12-26), which raised every idle
by about $4 and left the budgets as they were, so the gaps are smaller than
intended, and in us-east-1 on minimal the 80% line is now under the idle:
85 (line $68) is $1 short without the assistant and 95 is $2 short with it.
Whether to raise any of them is the owner's decision:

| Suggested `budget_monthly_usd` with the assistant | Minimal | Full |
| --- | --- | --- |
| af-south-1 | 125 (110 + 11.36; 80% line $100, $6 above the ≈ $94 idle, as $88 is above ≈ $82) | 245 (220 + 20.91; 80% line $196, $4 above the ≈ $192 idle) |
| us-east-1 | 95 (85 + 9.10; 80% line $76, $2 below the ≈ $78 idle) | 200 (180 + 16.40; 80% line $160, $5 above the ≈ $155 idle) |

Anything from 120 up clears the line on minimal in af-south-1 (80% of 120 is
$96); 125 is suggested so a month with some real use doesn't mail either.
The model spend isn't on the AWS bill, so the AWS budgets don't count it.

These idles are the Terraform defaults'. An optional part that is on comes
on top and is in none of them: the fixed egress, on in production, is about
$13 a month ([deployment.md § Fixed egress](./deployment.md#fixed-egress)).
Set a budget from the month's actual bill where there is one.

## The alarms

Counted from the `aws_cloudwatch_metric_alarm` resources under `infra/` and
the condition each is created on; the guard recounts them and fails when
this page or [infra/README.md § Cost](../infra/README.md#cost) says another
number. The deployment tier doesn't change the count: only `alarm_tier`
(default `"full"`) and the switches below do. The guard keeps a list of
every switch a condition may name and what it is by default (`ALARM_TERMS`),
works each one out from the variables' own `default`s and the locals, and
fails on a switch that is not listed or whose default is no longer what the
list says: an alarm behind a new switch is never left out of the count
unseen.

| Alarms on the Terraform defaults (`alarm_tier = "full"`) | Count |
| --- | --- |
| `alarms.tf`: the API Lambda (3), self-check, run-stamp drift, the billing, purge and other tick steps (3), mail sends, unhandled and client errors, failed sign-ins, the origin secret, migrate errors, RDS (6), SES (2), CloudFront (3), WAF | 26 |
| `jobs.tf`: the jobs DLQ, worker errors, throttles, heartbeat and tick delivery, the backlog, dead jobs, the alert storm and alert mail failures | 9 |
| `feeds.tf`: fetcher errors and throttles; the fetch-requests and ingest-results DLQs, the fetch-requests age and failed feed fetches (these 4 only while feeds are fetched one by one, which is the default: `chirps_source = "mirror"` with `dws_source = "store"` removes them) | 6 |
| `reports.tf`: the two render DLQs, the render-requests age, failed renders | 4 |
| `ses.tf`: the mail-events DLQ | 1 |
| `ingest.tf`: the mirror ingest DLQ | 1 |
| **Until the renderer exists** | **47** |
| `reports.tf`, once `renderer_image_tag` is set: renderer errors, throttles and duration | 3 |
| **With the renderer** (what the cost tables count) | **50** |
| With `assistant_enabled` (`alarms.tf`): the assistant's errors, throttles and p95 duration, the model proxy's errors and throttles, charge-failed, provider-failed, tokens-hourly, the Free pool at 50% and at 80% | + 10 |

More come with each optional part: 4 once `ingest_image_tag` is set (the two
mirror freshness alarms, ingest errors, a failed backfill), 4 with
`dam_observations_enabled` (≈ $0.40: the two dam pass heartbeats and the
WOfS and Waterbodies recencies), and one or two for each other switch that
has an alarm (the daily, DWS, ERA5-Land, IMERG, ECMWF, AgERA5, C3S and
climate-index copies, observed ET, station API feeds, Stripe billing, the
fixed-egress NAT), each at $0.10. On `alarm_tier = "essential"` the defaults
create 18 and the assistant 9.

An alarm costs $0.10 a month in both regions, billed for the hours it
exists. "Essential" therefore costs $3.80 a month less than "full": 32 fewer
alarms ($3.20), and two of the hourly custom metrics below ($0.60), whose
filters go with their alarms.

## Custom metrics and logs

The one place these are priced. Rates read on 2026-12-26 from the AWS Price
List API's AmazonCloudWatch offer files (publication 2026-12-17) for
[af-south-1](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonCloudWatch/current/af-south-1/index.json)
and
[us-east-1](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonCloudWatch/current/us-east-1/index.json);
the billing rules are from
[CloudWatch pricing](https://aws.amazon.com/cloudwatch/pricing/), read the
same day.

| | af-south-1 | us-east-1 |
| --- | --- | --- |
| Alarm, standard resolution (`CW:AlarmMonitorUsage`) | $0.10 | $0.10 |
| Custom metric, first 10,000 (`CW:MetricMonitorUsage`) | $0.30 | $0.30 |
| Logs, a GB ingested, Standard class (`DataProcessing-Bytes`) | $0.678 | $0.50 |
| Logs, a GB stored a month (`TimedStorage-ByteHrs`) | $0.036 | $0.03 |

**A custom metric bills only for the hours it receives data in**
("prorated by the hour and charges are incurred only when metrics are sent
to CloudWatch in a given hour"), so what counts is how often a metric
reports, not how many filters there are. A log metric filter with a
`default_value` reports 0 in every minute its log group receives anything
([AWS](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/MonitoringLogData.html)),
and filters that share a metric name feed one metric. On the Terraform
defaults:

| Custom metrics | Count | Reports in | In the totals |
| --- | --- | --- | --- |
| The worker's embedded metrics (`backend/src/lambda-worker.ts`) | 8 | every hour: the 5-minute tick writes them | $2.40 |
| Filters on the worker's log group: `JobDead`, `SelfCheckFailed`, `RunStampDrift`, `MailSendFailed` (the last three shared with the API's) | 4 | every hour, for the same reason | $1.20 |
| Filters on the API's log group only: `UnhandledError`, `ClientError`, `LoginFailed`, `OriginSecretRejected` | 4 | the hours the API logs in | not included: $0 to $1.20, by use |
| `FeedFetchFailed`, `ReportRenderFailed` | 2 | the hours a feed is fetched or a report rendered | not included: $0 to $0.60, by use |

So the totals carry 12 × $0.30 = $3.60, and an app in use around the clock
adds at most $1.80. The assistant adds 5 metrics (`AssistantChargeFailed`,
`AssistantProviderFailed`, `AssistantWeightedTokens` and the Free pool's
two), billed only for the hours someone chats: at most $1.50. The optional
data copies and observations publish their own. One that reports once a day
costs about a cent a month (30 of 730 hours), one that reports every hour
the full $0.30.

**The free allowances are not subtracted.** AWS gives 10 alarms, 10 custom
metrics and 5 GB of logs a month free, but once across the whole AWS
Organization, not per account
([AWS](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/useconsolidatedbilling-effective.html)),
and what the estate's other accounts use of them isn't known here. If this
account had them all to itself the bill would be $4.07 lower (≈ $78.17 in
af-south-1 on minimal, ≈ $89.53 with the assistant).

**The logs line is an assumption, not a measurement:** 0.1 GB a month,
ingested and stored once. The worker's ticks write a few MB, and Postgres
logs only statements over a second. At these rates ten times as much would
still be under a dollar.

## What grows with use

The fixed baseline above dominates for a long time. Usage-driven costs at
current prices (us-east-1; free tiers apply first):

| Driver | Price | Example |
| --- | --- | --- |
| Model runs (API/worker Lambda, 1 GB arm64) | ~$0.000013 per GB-s | 10 000 runs × 2 s ≈ $0.27 (inside the always-free 400 000 GB-s) |
| Server-side PDF reports | ≈ $0.0002 each | 1 000 reports ≈ $0.20 |
| Email (SES) | $0.10 per 1 000 | 10 000 alert emails ≈ $1 |
| WAF requests | $0.60 per million | |
| CloudFront | Free up to 1 TB and 10 M requests a month | |
| Database storage past 20 GiB | $0.115 per GiB (×2 Multi-AZ), capped by `db_max_allocated_storage_gb` (50) | |

The first thing to outgrow is the database instance class, not Lambda or
bandwidth: watch the RDS CPU, memory and burst-credit alarms. The Lambda
reserved-concurrency caps (`lambda_reserved_concurrency` 25, worker 8,
migrate 1, fetcher 2, renderer 2, mirror ingest 2; never `-1`, which the variables refuse) bound the worst case of an attack or a runaway job
(the API's 25 × 1 GB busy all month is about 65 M GB-s, ≈ $1 150 at af-south-1's
arm price, ≈ $1 320 with request charges; it was ≈ $530 at the old cap of 10,
issue #541; `lambda-throttles` pages on saturation and the daily budget a day later;
[infra/README.md § Cost](../infra/README.md#cost)),
and the budgets page on a day over the daily amount, at 80% and 100% of the
month and on a forecast over 100% (after ~5 weeks of history), plus Cost
Anomaly Detection once it is turned on after the first apply
([deployment.md § Budget alerts](./deployment.md#budget-alerts)).

## Cheaper options, and why they aren't used

| Option | Saves | Why not |
| --- | --- | --- |
| Drop WAF | ~$10 | It is the API's rate limit and the brute-force guard on sign-in. |
| API Lambda outside the VPC, public RDS | ~$29–38 (no endpoints) | Puts the database on the internet behind only a password. Conflicts with [security.md](./security.md). |
| NAT gateway instead of endpoints | Costs *more* (~$33 + data) | The fetcher and renderer run outside the VPC so the private VPC needs no NAT. The fetcher and mirror-ingest get one fixed address through a NAT *instance* in a VPC of their own (`fixed_egress_enabled`, about $13/month, on in production: CHC limits by address; [deployment.md § Fixed egress](./deployment.md#fixed-egress)). The one NAT *gateway* is the API's route to Stripe (`stripe_egress_enabled`, off by default, needed with `billing_provider = "stripe"`): about $45/month in af-south-1 (~$33 in us-east-1) plus data, on either tier once Stripe billing is on, since checkout is user-facing ([deployment.md § Stripe egress](./deployment.md#stripe-egress)). |
| Stop RDS when idle | Up to ~$12 | AWS restarts a stopped instance after 7 days; not a production pattern. |
| Region us-east-1 instead of af-south-1 | ~$14–33 depending on tier | Adds a POPIA cross-border transfer and ~200 ms to every API call ([deployment.md § Region](./deployment.md#region-recommendation)). |

### Alternatives if cost becomes a real objection

Neither is built; both are recorded so the decision isn't re-derived.

| Alternative | ≈ $/month (minimal) | Keeps data in SA | Tradeoff | Switch when |
| --- | --- | --- | --- | --- |
| **NAT instance** (e.g. a `t4g.nano`, plus its Elastic IP) instead of the 4 interface endpoints | ~$45–50 (af-south-1, estimated) | Yes | One more server to patch; email and job wake-ups stop if it dies until it's replaced | The client pushes back on the hosting fee |
| **Hosted Postgres** (Supabase / Neon paid plan, with backups) instead of RDS, no VPC | ~$40–45 (estimated: ~$20 of AWS plus the plan) | Only if the provider has a South African region | A new sub-processor holding client data (privacy notice, vendor review); the free tiers pause idle projects and have no backups, so never those | Data may leave SA *and* the client wants no servers at all |

This is why threkir's AWS bill is ~$3: its database is Supabase, outside
AWS, so it needs no VPC and no endpoints.

## Where the data lives

**Decision: host in af-south-1 (Cape Town) while the users are South
African.** This is not legal advice; confirm with counsel and the CISO
before go-live.

- **POPIA doesn't strictly require data to stay in South Africa.** Section
  72 allows a transfer abroad with adequate protection (for AWS, its DPA),
  consent or a contract ([deployment.md § Region](./deployment.md#region-recommendation)).
- **Government data can.** The National Data and Cloud Policy (Government
  Gazette 50741, 31 May 2024) requires government data that bears on
  national security and sovereignty to be stored only in South Africa; the
  draft's broader localisation of all critical-information-infrastructure
  data was dropped from the final policy
  ([ENS](https://www.ensafrica.com/news/detail/8715/south-africas-new-national-cloud-and-data-pol),
  [Bowmans](https://bowmanslaw.com/insights/south-africa-the-national-policy-on-data-and-cloud-some-highlights/)).
  Water-use licence evidence, or a DWS / CMA client, could bring data into
  that scope; ask when a government body becomes a user.
- Keeping everything in af-south-1 removes both questions, costs ~$14 a
  month more than us-east-1 on the minimal tier and cuts ~150 ms off every
  API call. Terraform holds the stack to af-south-1 unless
  `data_outside_south_africa = true`, which is only for a rewritten privacy
  notice (`variables.tf`, `aws_region`).

**Other countries later: one deployment per jurisdiction, not one global
database.** The Terraform already takes `aws_region`, and every project's
data is isolated by RLS, so a second country is a second stack in its own
region (its own database, domain or subdomain, SES identity and budget),
applied from the same code. That keeps each country's data under its own
law, with no cross-border replication to justify. Don't build multi-region
support before a second country is signed: each new jurisdiction needs its
own legal review (residency, privacy notice, sub-processors) anyway, and
the per-stack cost is the minimal tier's ~$69–82 a month, depending on the
region.

## Before choosing

- Plan question 15 (may the data leave South Africa?) is still open; the
  recommendation above assumes af-south-1 regardless, which puts both
  tiers about 20–24% above us-east-1.
- Loop in the CISO or Security Analyst on the tier choice if this deployment
  falls under the company's SOC 2 scope: availability commitments and backup
  retention are the Availability criteria's territory.
- Non-AWS costs: none today. The domain is already owned, and GitHub Actions
  is free for a public repository.
