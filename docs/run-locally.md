# Running locally

Everything runs on a laptop with no cloud account: Postgres and Mailpit in
docker, the API on Node, and the site on Vite.

## Prerequisites

- **Node.js 24, at 24.23.0 or later** (`.tool-versions` names the release;
  `node --version`). Older 24 releases have a V8 fault that can corrupt one
  of the engine's summaries (issue #973), so `pnpm check:pins` and
  `pnpm test:guards` fail on them. On this workstation it comes from nvm
  (`nvm install 24`, then `corepack enable` for that release).
- **pnpm 10** via Corepack (`corepack enable`). Don't `npm install -g` it.
- **Docker** with the compose plugin (`docker compose version`).
- *(Only for importing workbooks)* **Python 3.14** with `openpyxl` in a virtual
  environment.
- `psql` (optional) for `pnpm dev:db:psql`.

## One-time setup

```bash
pnpm run setup
```

This runs `pnpm install`, then `pnpm dev:db:up` (Postgres 17 on
**127.0.0.1:5434**, waiting until it is healthy), then `pnpm dev:db:migrate`,
then the synthetic reference data (`pnpm import:quaternaries`,
`import:gauge-stations`, `import:dam-register`, `import:land-cover`, `import:crop-types`, `import:evaporation`,
`import:evaporation-stations`, `import:map-grid`, `import:rivers`, `import:gazetteer`; see
[Map](#map)), then `pnpm dev:mail:up` (Mailpit, see [Email](#email)), then `pnpm dev:s3:up`
(MinIO, for report PDFs and evidence packs' reproduction bundles, see
[Reports](#reports)).
On first boot of the empty volume, `dev/postgres/00-roles.sql` creates the
`water_app` login role and the `water_test` database. The migrations then
create the schema.

No env files to write. `backend/.env.development` and
`frontend/.env.development` are committed and hold only throwaway local values:

| Variable | Local value | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | `postgresql://water_app:water_app@127.0.0.1:5434/water` | The runtime connection, bound by RLS |
| `MIGRATION_DATABASE_URL` | `postgresql://water:water@127.0.0.1:5434/water` | Schema owner, used for migrations |

In a git worktree both URLs point at that worktree's own dev database,
`water_w<tag>` (see below), not `water`.
| `AUTH_JWT_SECRET` | a dev-only string (≥ 32 chars) | Signs session cookies. Production uses a real secret. |
| `ALLOWED_ORIGINS` | `http://localhost:7777` | CORS allow-list (with credentials) |
| `COOKIE_SECURE` | `false` | Session cookie `Secure` flag; local dev is plain http. Unset (Secure on) when deployed. |
| `CLOUDFRONT_SHARED_SECRET` | empty | Empty turns the CloudFront header check off locally |
| `SITE_URL` | `http://localhost:7777` | Base of the links in emails |
| `PORT` | `3001` | Local dev server port; the backend respects it |
| `COOKIE_SECURE` | `false` | Session cookie `Secure` flag; off for local http, unset (on) in every deployed environment |
| `MAIL_TRANSPORT` | `smtp` | `smtp` → Mailpit locally; `log` prints emails to the console; `ses` in production |
| `SMTP_HOST` / `SMTP_PORT` | `127.0.0.1` / `1026` | Mailpit's SMTP port |
| `MAIL_FROM` | `IC-WBT <no-reply@localhost>` | Sender |
| `RUNS_KEPT_PER_PROJECT` | `20` | Runs kept per project; each new run deletes the oldest beyond it (default 20 when unset or invalid) |
| `JOB_TRANSPORT` | `inprocess` | How the job worker is woken: `inprocess` (the local worker polls and LISTENs), `memory` (tests), `sqs` (production). See [Background jobs](#background-jobs) |
| `JOB_POLL_SECONDS` | `15` | How often the local worker looks for due jobs without a wake-up |
| `REPORT_RENDERER` | `inline` | Where a report PDF is printed: `inline` (the worker's own headless Chromium), `sqs` (production's renderer Lambda). See [Reports](#reports) |
| `RENDER_SITE_URL` / `RENDER_API_URL` | `http://localhost:7777` / `http://localhost:3001` | The site the renderer opens, and the API it signs in to |
| `STORAGE` | `local` | Where PDFs go: `local` = MinIO from docker-compose; `s3` in production |
| `REPORTS_BUCKET` / `S3_ENDPOINT` | `water-reports` / `http://127.0.0.1:9002` | The bucket (created on first use) and MinIO's API |
| `PACKS_BUCKET` | `water-packs` | Issued evidence packs' files: the reproduction bundle, stored when a pack is issued (created on first use; [evidence-pack.md § Reproduction](./evidence-pack.md#reproduction)) |
| `REPORT_DOWNLOADS` | `presigned` | How the download route signs a PDF link: `presigned` = a 60 s MinIO GET; production uses `cloudfront` (a CloudFront signed URL on the site's `/reports/*`, with `CLOUDFRONT_KEY_PAIR_ID` / `CLOUDFRONT_PUBLIC_KEY` from Terraform and `CLOUDFRONT_PRIVATE_KEY` from sops; security.md § Reports) |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | `minioadmin` / `minioadmin` | MinIO's documented default login, for the local container only (`pnpm check:env` holds them to it) |
| `ALERTS_TOKEN_SECRET` | a dev-only string (≥ 32 chars) | Signs alert emails' unsubscribe and "Was this useful?" links (the worker). Production gets a random one from Terraform. See [Alerts](#alerts) |
| `API_PUBLIC_URL` | `http://localhost:3001` | Where a mail client posts an alert's one-click unsubscribe (production: `SITE_URL/api`, the default) |
| `ALERTS_ENABLED` / `ALERTS_DAILY_CAP` | `true` / `5` | The alert kill switch (`false`, `0`, `off` or `no`, any case, switches alert emails off; unset or anything else is on), and immediate alert emails per person per day (a whole number, 0 or more; anything else is the default 5) |
| `BILLING_ENFORCED` | `false` (code default) | Whether plan limits refuse anything. Phase 1 is shadow mode: usage is counted and shown, nothing is refused, and the API only reports this as `enforced` ([billing.md](./billing.md#billing_enforced)) |
| `REVERSE_TRIAL` | unset (off) | The 14-day Pro reverse trial on a first verification, once per canonical email; only `true` together with `BILLING_ENFORCED=true` grants one ([billing.md § The reverse trial](./billing.md#the-reverse-trial-built-off)) |
| `BILLING_PROVIDER` | `mock` (code default) | The billing provider the webhook route serves: `mock` (events signed with the dev key below), `manual` (no webhooks) or `stripe` ([billing.md § Webhooks and providers](./billing.md#webhooks-and-providers)) |
| `BILLING_WEBHOOK_SECRET` | `dev-only-billing-webhook-secret-…` (committed, `.env.development`) | Signs and checks billing webhook events. The committed value is a public dev-only key; production refuses the mock, and Stripe's real secret lives in infra-secrets ([deployment.md § 2. Secrets](./deployment.md#2-secrets-one-time-then-as-needed)) |
| `BILLING_ENVIRONMENT` | `local` (code default) | This deployment's billing tag: checkout stamps it into the subscription's metadata, and the webhook cancels and refunds an orphan only when the event carries the same one ([billing.md § The route](./billing.md#the-route), "Only this deployment's"). Leave it unset locally; the fixtures carry `local`. Production sets the site's domain |
| `STRIPE_SECRET_KEY` | unset (never set locally) | Stripe's API key, for checkout and the Customer Portal with `BILLING_PROVIDER=stripe` only. The mock needs none: its checkout and portal are pages on the local API ([billing.md § The mock](./billing.md#the-mock)). Production requires a live key (`sk_live_…` or `rk_live_…`) from infra-secrets; never put a real key in an env file here |
| `PUBLIC_API_URL` (frontend) | `http://localhost:3001` | `/api` in production |
| `PUBLIC_REVERSE_TRIAL` (frontend) | empty (off) | The pricing page's "14 days of Pro free" line; only `true` shows it. A build-time mirror of `REVERSE_TRIAL`, since the prerendered page can't ask the API: set it with `REVERSE_TRIAL` and `BILLING_ENFORCED` ([billing.md § The pricing page and the trial](./billing.md#the-pricing-page-and-the-trial)) |
| `PUBLIC_WAF_CAPTCHA_SCRIPT_URL`, `PUBLIC_WAF_CAPTCHA_API_KEY` (frontend) | empty (no sign-in CAPTCHA: there is no WAF locally) | set by `deploy-frontend.yml` from Terraform outputs (security.md § Sign-in CAPTCHA) |

To override something on your machine, create a gitignored
`.env.development.local` next to the committed file. It wins.

## Run the app

```bash
pnpm dev
```

- **Frontend:** http://localhost:7777
- **Backend:** http://localhost:3001 (`GET /health` → `{ "ok": true }`)
- `pnpm dev` starts Postgres first (`pnpm dev:db:up`, which returns at once when
  it is already up), so a reboot or a `pnpm dev:db:down` doesn't leave the
  backend failing with `ECONNREFUSED 127.0.0.1:5434`. `dev:full`,
  `dev:run:backend` and `dev:run:worker` do the same. Mailpit and MinIO stay
  opt-in (`pnpm dev:mail:up`, `pnpm dev:s3:up`). Every checkout, git worktrees
  included, drives the same containers: `docker-compose.yml` fixes the compose
  project name, so `pnpm dev:db:down` in any of them stops the shared database.
  The `dev:*:up` scripts pass `--no-recreate`: a plain `docker compose up`
  from another checkout sees the `./dev/postgres` mount at a different
  absolute path, takes the service as changed and recreates the shared
  container, dropping every other session's connections mid-run (issue #945).
  So after a Postgres image bump, recreate it on purpose with
  `pnpm dev:db:recreate` (and `pnpm dev:down` before `dev:mail:up` or
  `dev:s3:up` for theirs), when no other session is using it.
- **Everything at once:** `pnpm dev:all` starts Mailpit, MinIO (with the
  map's basemap when one is cached; it never fetches one, see
  [maps.md § Basemap](./maps.md#basemap)) and then `pnpm dev:full` (Postgres,
  frontend, backend and the job worker). Ctrl+C stops the app; `pnpm dev:down`
  then stops every container. Their volumes stay, so the data and the uploaded
  tiles are there next time. Like `dev:db:down`, it stops the containers every
  checkout shares.
- Each checkout has its **own dev database** in that Postgres: `water` in the
  main checkout, `water_w<tag>` in a git worktree (`<tag>` is 16 hex digits
  from its path, the same as its `water_test_w<tag>`; testing.md § Several
  checkouts at once). The backend's dev entry points
  (`backend/src/config/devEnv.ts`) point `DATABASE_URL` and
  `MIGRATION_DATABASE_URL` at it, and `pnpm dev` / `pnpm dev:db:migrate`
  create it on first use. A new worktree's database starts empty: run
  `pnpm seed:examples` there for the demo catchments. This keeps a branch's
  unmerged migrations out of the main checkout's database; when one branch
  migrated `water` and then renumbered that migration before merging, the
  main checkout's dev server refused to start ("applied but its file is
  missing"). `DEV_DB_NAME=water` (in the worktree's
  `backend/.env.development.local`) shares the main checkout's database
  instead; only a local URL naming `water` is redirected, so a custom
  `DATABASE_URL` is left alone.
- The backend applies any pending migrations every time it starts or restarts
  (`backend/scripts/dev-server.ts` under `tsx watch`, which also watches `backend/migrations/`).
  So a database set up before a new migration landed, or a `git pull` that adds one while
  `pnpm dev` is running, catches up instead of failing requests with a 500.

Register an account on the site. The first user needs no invitation, and each
user starts with no projects.

## Example catchments

```bash
pnpm seed:examples          # needs dev:db:up; about a minute with the showcase
```

This loads four invented catchments, the **showcase** and the **licence comparison map** (both below), each with one run (published by its
owner, WP-2.3; Sandspruit's with an advisory notice in English and
Afrikaans), for two local demo
users: `demo@example.com` and `analyst@example.com`, password `demo-password`
(they exist only in your docker Postgres). The team "Demo Catchment
Consultants" (demo is admin, analyst a member: the demo user's name, not the
`analyst` role of issue #960, which no seed user holds) owns Kleinberg and Droëvlei;
analyst owns Sandspruit and shares it with demo as a viewer; demo owns
Oranje, seeded after the other three, so a database seeded before it gains it
on the next `pnpm seed:examples`. Two demo
**farmers** (WP-2.1) see only their own farms: `farmer1@example.com` is linked
to Vaalbank (Sandspruit), `farmer2@example.com` to Rietspruit (Sandspruit) and
Kareebos (Droëvlei), same password; each reads their farm's published
figures through `GET /projects/:id/farm/:nodeId` (the farm page is
WP-2.6's). A demo **applicant** (WP-3.3), `applicant@example.com`, is a
contributor on Sandspruit, linked to Klipdrift, with one submitted
application doubling its dam and keeping the EWR in the river before River
to dam fills it (the hands-off condition a new licence carries, so its
evidence report passes the river checks, [evidence-pack.md](./evidence-pack.md#what-stops-issue-on-the-river);
`backend/scripts/examples/application.ts`): sign in as them for the Applicant view, or as
analyst@ for Sandspruit's **Applications** tab to decide it. To try a **share link** (WP-2.3 phase 2), sign in as the owner
(analyst@ for Sandspruit, demo@ for the team's catchments), make one on the
Overview's Share links panel and open it in a private window; the showcase
has one already, but its URL was shown only when it was made, so make your own. Every name and
number is synthetic, so the examples are committed
(`backend/scripts/examples/`) and work on any clone. Re-seeding gives the same
projects. Kleinberg also ships in the frontend as the example a new user can
start from on an empty project list (**Start from an example**, docs/ui.md §
Project list): `pnpm gen:example` writes it to
`frontend/src/lib/components/projects/exampleCatchment.generated.json`, and
`backend/scripts/example-file.test.ts` fails until you rerun that after
changing the examples or the model's fields. Each runs Per unit (the only
flow generation method from engine 1.109.0, issue #658; they were on
Fragmentation with a Per unit setup before): every unit with land has an invented
MAP and the rain gauge its MAP, so every unit runs on the gauge × its MAP
ratio and the EWR is split by each unit's MAP-weighted natural runoff, with
no unit left on the catchment rain. Between them they show every feature of
the current engine:

| Example | What it shows |
| --- | --- |
| **Kleinberg** (winter rainfall) | A branching network with four fruit farms on drip and micro irrigation. Two winter transfers leave the upper dam by priority. The rain gauge has a blank spell, a logger fault exported as zeros (a flagged zero-rain run) and a fortnight entered as 0 mm (a listed missing period). Bias-corrected CHIRPS fills all three. The weir drowned in the 2013/14 floods, so that water year is excluded from calibration, and its flat top shows in the data checks. A GR4J fit is stored (**Calibration → Fit the parameters**, its fit record), with split-sample and dry → wet validation. |
| **Droëvlei** (water-stressed) | Farms run short and the EWR is often missed. It has sprinkler, flood and micro irrigation, shallow dams (one a leaky earth dam with seepage), a smaller soil-water store and a higher dam evaporation factor. The curtailment report covers the last four water years. A logger beside the weir drifted high in 2020/21, and the gauge-vs-logger check flags that year. |
| **Sandspruit** (summer rainfall) | A bigger tree with a mid-catchment gauge and maize under centre pivots. Three transfers: two of equal priority share one dam pro rata, and one has a daily cap. Calibration is scored over a window. It also has a gauge on a neighbouring river as a reference series, a 10-day forecast that extends the run past the record, and a WR2012-style reference: the run notes that its natural flow is 11 % below it. It is the one example with a catchment map (Map tab): boundary, parcels, dams, gauges and streams, all invented. |
| **Oranje** (river abstractions) | The client checklist's river abstractions (#342 items 4–5, docs/model.md §2.7j), near Upington on the lower Orange (the rainfall is invented, wetter than the real thing). **Rivierplaas** waters its vines from its dam, with a village and stock water ranked 1 and 2 before the crops, and runs a **packhouse** from the river through its own pump, on weekdays only (an on/off schedule with the weekend off) with a pool at the pump. **Wingerdhoek** irrigates its crops from its own river pump and pool (the pump is the limit on some days), supplies a **town** from the river, and pipes water **out of the catchment** from its dam, last. Its map has the boundary, parcels, dams, the weir and a point at each pump; with HydroRIVERS loaded (`pnpm dev:tiles:rivers`) the Map tab's **River network** layer draws the real Orange around it. |

Every dam has a surveyed full-supply area, so dam evaporation and rain on the
dam are not estimated. The only run warnings are the ones each example is built
to show (the CHIRPS and zero-rain infill, the drowned weir, the logger, the
WR2012 note), plus the plausibility check on Droëvlei (2015/16) and
Sandspruit (2014/15 and 2015/16), where the fitted GR4J falls more than 10 %
short of the invented weir record's volume (model.md §2.10d). `backend/scripts/examples/catchments.test.ts` fails if any other
warning appears, if a self-check fails, or if an example stops parsing as a
project document. So an engine or schema change that leaves the examples
behind shows up in `pnpm test`.

### The licence comparison map

**Example · Licence comparison map**, owned by `demo@example.com`, with
`analyst@example.com` a viewer and **What viewers see** on, so both see the
Allocations tab's map (issue #510, [allocations.md § The
map](./allocations.md#the-map)). Open **Allocations**, press **Show the
map**. Eight invented units on one river (`backend/scripts/examples/licenceMap.ts`,
seeded by `licenceMapSeed.ts`): Groenkloof uses about 80 % of its volume
(green) and holds a groundwater registration too (it has no borehole, so the
**Groundwater** choice shows it using none of it); Oranjedraai 105 % and
Randhoek exactly 100 % (orange, the band's lower edge); Rooiheuwel 130 %
(light red); Brandvlei 200 % (bright red); Grysvlakte uses water with nothing
registered (grey, hatched); Stilwater has no demand and nothing registered
(outline only); Sonderkaart has no area on the map, so it is listed under
it. The volumes aren't fixed numbers: after the baseline run the seed reads
each unit's modelled mean surface use per whole water year from the
comparison and registers that use ÷ its target ratio, so the bands hold
whatever the engine's numbers do. Each unit's volume is shared by two or
three invented registered users (`backend/scripts/examples/farmers.ts`: Jim
Bean, Joe Bloggs, Jack Daniels …, each "(invented)"), each with an irrigated
area and, but on Brandvlei, a share of the dam's storage, set from the
unit's planted area and its dam ÷ targets of their own, so **Shade by ›
Irrigated area** and **Dam capacity** show every band too (Randhoek's area
sits exactly on the orange band's edge). `licenceMap.test.ts` asserts each
unit's band for every measure. Seeded after the showcase and skipped with it (`SEED_SHOWCASE=0`);
built under a working name and renamed when complete, so an interrupted seed
is replaced by the next one.

### The showcase

**Example · Showcase (every feature)**, owned by `demo@example.com` in the
demo team (so analyst@ edits it), exists so you can click on anything and
find an example of it. Sign in as demo@ (password `demo-password`);
publishing, deciding and evidence packs ask for two-step sign-in unless `MFA_REQUIRED=false` is in
`backend/.env.development.local` ([Two-step sign-in](#two-step-sign-in)).
farmer2@ farms two of its units and applicant@ is a contributor on a third.
It is seeded after the others, through the app's own API
(`backend/scripts/examples/showcaseSeed.ts`, the model in `showcase.ts`, its
map in `showcaseMap.ts`), and every run is the engine's. An existing showcase
is left alone; a seed that stopped part way is deleted and made again (or set
aside by name, once its evidence nomination keeps it for good).
`SEED_SHOWCASE=0` leaves it out (the e2e suite does). What each tab shows:

| Tab | In the showcase |
| --- | --- |
| **Network / Hydrological units / Dams** | Three units with dams on one river, a mid-catchment gauge, an **other water user** (a town's water works with a pump capacity, returning 40 %), two **boreholes** (one supplemental to the crops, one filling a dam in a drought, with an annual cap), a **river abstraction** with a pool for Rivieroewer's crops, in a **crop supply table** (40 % from its own dam, 40 % from the river, 20 % piped from Kransdal's dam), two **EWR sites** (the gauges), and **land cover** (a pine plantation and invasive riparian trees). The Kransdal dam has a firm-**yield** result. |
| **Crops & demand** | Five crops, each with a default irrigation system; the project's own **irrigation systems** table has micro-sprinkler's efficiency edited (0.78) and a row of its own (*Subsurface drip (farm trial)*), which Vleiplaas's lucerne uses as a per-unit override. Demand objects in **m³/day** (a packhouse that rests at weekends), in **l/s** (a school and clinic) and **per unit** (a village per person with a holiday peak, a dairy herd per head). |
| **Transfers** | Kransdal → Vleiplaas in four months, and Kransdal → Rivieroewer with a **rate per month**. |
| **Data / Model settings / Calibration / Project** | Catchment rain with a blank spell CHIRPS fills, an observed weir and a logger that drifts in 2022/23, a reference gauge, a 10-day forecast; a calibration window with one excluded year, a stored GR4J **fit**, a reporting window, a WR2012-style check, a declared uncertainty rule (Model settings › Evidence). **Data feeds** (on Data): a CHIRPS feed over the map's boundary and a DWS gauge feed, both switched off (their synthetic fixtures are recent days, which would leave a gap after this 2010–2024 record). A weekly **scheduled report** (on Project). |
| **Map** | The boundary, a parcel and a dam for each unit, both gauges, the town's works, the river, the boreholes, the river pump and the plantation, on the synthetic reference data's footprint, so the quaternary lookup, cultivated area from land cover and evaporation from the map all answer. |
| **Runs & results / Compare** | *Before calibration (GR4J defaults)*, *Calibrated baseline* (pinned, with notes, **published** with a 20 % restriction notice in English and Afrikaans, nominated as **evidence**, with an uncertainty **ensemble**) and *Forecast (next 10 days)*: compare the first two to see the fit's effect. A **sensitivity sweep** and a **seasonal outlook** (demand at 100, 90 and 80 %). |
| **Scenarios** | Five on the calibrated baseline, each with its run: a bigger dam, a new feedlot (a new demand), WUA **drought restrictions**, a crop change, and a drier climate (−15 % rain); and a cumulative **assessment** of the dam raise and the feedlot together. |
| **Applications** | applicant@'s submitted *Raise the Vleiplaas dam*, run, with its prompts answered, for demo@ or analyst@ to assess: the dam raised by half, with a **pass-inflow release** that lets the EWR required at Vleiplaas through its on-channel dam before it stores (a hands-off flow would bind nothing there: the unit has no river pump and no River to dam). The seeds confirm nobody as acting for the responsible authority, so nobody can record the decision locally until you confirm one, as the operator does on the authority's letter: `pnpm dev:authority:confirm <project-id> <email> --reference "<letter>"` (an editor or owner of the project, e.g. demo@example.com; 229, docs/deployment.md runbook). |
| **Allocations** | Ten invented registered users (`farmers.ts`: Jim Bean, Joe Bloggs, Jane Doe on Kransdal; Jack Daniels, Piet Pompies, Sarel Seemsaadjie, Jan Rap on Vleiplaas; Joe Soap, Tannie Sannie, Johnny Walker on Rivieroewer, each "(invented)"), eleven rows held every way the app knows: a licence with months and a condition, registrations, an existing lawful use claimed and one verified, two groundwater general authorisations, a Schedule 1 use and a dam's storage (21b). Each take states its registered volume and most an irrigated area and a share of the unit's dam. Against the calibrated baseline, **Registered against the run, per hydrological unit** reads Kransdal within the band on all three, Vleiplaas above (more planted, used and dammed than registered) and Rivieroewer below; the town's water works use water with nothing registered (`showcase.test.ts` holds them there). Shown to viewers by unit. |
| **Report / Evidence pack** | The evidence report of the calibrated baseline, and an evidence **pack** left a draft (signing and issuing need two-step sign-in). |
| **Notes / History / Alerts / Share** | Notes on the project, a unit, a run and a scenario; the history of everything above; alert rules (a dam below 30 %, an EWR forecast failure, farms short) and demo@'s own subscription; a share link to the published baseline. |

## Email

Every email the backend sends locally (confirm your address, password reset,
invitations) is caught by **Mailpit** in docker — nothing leaves the laptop:

```bash
pnpm dev:mail:up            # start Mailpit (SMTP 127.0.0.1:1026)
pnpm dev:mail:open          # open the inbox at http://localhost:8026
pnpm dev:mail:status | dev:mail:logs | dev:mail:down
```

It listens on 1026/8026 rather than Mailpit's default 1025/8025 so it can run
beside other projects' Mailpit. To try the flows: register (a "Confirm your
email" message arrives), use "Forgot password?" on the sign-in page, or add an
address with no account to a project's members (an invitation arrives with a
`/register?invite=…` link).

Without Mailpit running, sending fails with a logged error and the request
still succeeds. If you'd rather not run it at all, put `MAIL_TRANSPORT=log` in
`backend/.env.development.local` and the emails (links included) are printed
to the backend console instead. The DB tests use an in-memory transport and
the e2e stack uses `log`, so neither needs Mailpit.

## Two-step sign-in

An account can add an authenticator app on the Account page (issue #282,
[security.md § Two-step sign-in](./security.md#two-step-sign-in)): scan the
QR code with any TOTP app on your phone (Google Authenticator, Microsoft
Authenticator, Aegis, 1Password …), or type the key it shows. Nothing leaves
the laptop: the code is checked locally and the QR code is drawn in the page.
The TOTP secrets are sealed with `APP_ENCRYPTION_KEY`, a `dev-only-`
placeholder in the committed `backend/.env.development`; changing it voids
every authenticator set up against your local database.

**The requirement is on here too**, as in production: publishing to
farmers, deciding an application, endorsing a baseline, recording a
registration check and signing, issuing or withdrawing an evidence pack
always, and an owner's actions (members, invites, API keys, data feeds,
share links, deleting a project), a team admin's and a run's sign-off
where the project or team turns on **Require two-step sign-in** (off by
default; Project page, team settings), answer `403 mfa_required` until the
account has an authenticator, and `403 mfa_step_up` from a session signed
in before it was added. The seeded
demo accounts (`pnpm seed:examples`) start without one: set one up on the
Account page, or, to try those actions without a phone, put
`MFA_REQUIRED=false` in `backend/.env.development.local` and restart the
backend (Lambda refuses that setting). With it on, a refused action shows
a banner on the workspace pages linking to the Account page; with it off,
neither that banner nor the Account page's warning shows. The DB tests and the e2e API server
set it themselves; `stepUp.db.test.ts` and `two-step-signin.spec.ts` test
the feature with it on and off.

**Codes by email** (206) need no phone: turn them on from the same panel
and the codes land in Mailpit (`pnpm dev:mail:up`, http://localhost:8026),
or in the backend's console with `MAIL_TRANSPORT=log`. Sends are a minute
apart and at most five an hour per account, as in production; to send again
sooner locally, `pnpm dev:db:psql`, then
`DELETE FROM mfa_email_send WHERE user_id = '…';`.

**Can't get a code and lost the recovery codes** (205; security.md §
Two-step sign-in → Recovery): at the sign-in's code step, the recovery code
link, then **Lost your phone and your recovery codes?** (or, for codes by
email alone, **Can’t get the email and lost your recovery codes?**) emails a
confirmation link (Mailpit). Opening it starts the 3-day wait; the worker
(`pnpm dev:full`, or one `pnpm dev:jobs:tick`) sends the daily reminders and
completes it. To finish one now, end its wait in the database and tick:
`pnpm dev:db:psql` then `UPDATE mfa_reset SET effective_at = now() WHERE ended_at IS NULL AND confirmed_at IS NOT NULL;`.

Without a phone, a code for a secret is one line in the backend workspace:
`pnpm -C backend exec tsx -e "import('./src/auth/totp.ts').then(t => console.log(t.totp(t.base32Decode(process.argv[1]), Date.now())))" <SECRET>`
(the key the Account page shows, spaces removed). Lost the codes and the
app locally? `pnpm dev:db:psql`, then
`DELETE FROM user_recovery_code WHERE user_id = '…'; DELETE FROM user_totp WHERE user_id = '…'; DELETE FROM user_email_otp WHERE user_id = '…';`.

## Alerts

Alert emails (WP-2.13, [architecture.md § Alert emails](./architecture.md#alert-emails))
go to Mailpit like every other email, sent by the worker, so run
`pnpm dev:full` (or `pnpm dev:run:worker` beside `pnpm dev`) and
`pnpm dev:mail:up`. To try them:

1. In a catchment with a published run, open Overview → **Set up alert
   emails**, switch **Farm dams** on for a farm and set the level above its
   dam (say 99 %), then Save. That evaluates at once: the worker opens the
   alert and mails the farm's farmers (`seed:examples`' farmer1@ /
   farmer2@example.com) and the editors and owners.
2. Mailpit shows the mail with its *Stop these emails* link
   (`/alerts/unsubscribe#t=…`) and its `List-Unsubscribe` headers; the
   one-click address is `API_PUBLIC_URL/alerts/unsubscribe?token=…`. Under
   the button, *Was this alert useful? Yes · No* opens
   `/alerts/feedback#t=…&a=yes|no`: pick an answer, add a comment and press
   **Send** (opening the link records nothing). The answers show under the
   rule editor as **Was it useful?**.
3. Lower the level below the dam (plus 5 points) and save to clear it; raise
   it again for a second crossing and a second mail.
4. Each person's choices are at `/account/alerts`. More than 5 immediate
   alerts in a day go into the next 06:00 digest (06:00 in the project's time zone, SAST by default): `pnpm dev:jobs:tick`
   sends what is due.

`ALERTS_ENABLED=false` in `backend/.env.development.local` is the kill
switch (restart the worker): nothing is sent, and waiting mails are dropped.

**A bounce or complaint.** There is no SES locally, so nothing ever
bounces. `pnpm dev:mail:bounce <email>` stands in for it: it builds the event
SES would publish for that address and runs it through the worker's own
handler (`mail/suppression.ts`) against the local database. Add
`--complaint` for a spam complaint, or `--transient` for a full mailbox
(which changes nothing). That person's alert emails pause, and their
account and alert pages show why, with **Turn alert emails back on**
(which, locally, just clears the flag; in production it also takes the
address off SES's suppression list).

```bash
pnpm dev:mail:bounce farmer1@example.com
```

## Background jobs

Some work runs later, in a worker, instead of inside a request: the data
feeds (below), automatic re-runs after new data, and alert emails ([architecture.md § Background work](./architecture.md#background-work)).
Locally the worker is one Node process against the same Postgres, with no AWS
and no queue emulator (`JOB_TRANSPORT=inprocess`, the default). It is opt-in:

```bash
pnpm dev:full               # pnpm dev + the worker, all three in one terminal
pnpm dev:run:worker         # the worker on its own, beside a running pnpm dev
pnpm dev:jobs:tick          # run every due job once, print what happened, exit
```

The worker ticks every `JOB_POLL_SECONDS` (15) and straight away when a job
is queued (the job table's insert trigger NOTIFYs `job_queued`). Each job runs
as the user who queued it, so a job fails (and says why) if that user has
since lost the role. Without the worker, jobs just wait in the table: the
project's `GET /projects/:id/jobs` shows them `queued`, and the next tick runs
them. Stopping the worker mid-job is safe: the job is claimed again once its
lease (`JOB_LEASE_SECONDS`, 6 minutes) runs out.

**Automatic runs** (Model settings → Automatic runs, off by default) queue a re-run
after new data, due after the project's wait (15 minutes by default). Set the
wait to 0 while trying it out: with the worker running (`pnpm dev:full`), an
upload's run then appears within seconds; without it, `pnpm dev:jobs:tick`
runs it ([architecture.md § Automatic runs](./architecture.md#automatic-runs)).

## Data feeds

Data → **Data feeds** attaches CHIRPS rainfall, the CHIRPS-GEFS forecast
or a DWS gauge to a project ([architecture.md § Data feeds](./architecture.md#data-feeds)).
Locally they need **no network**: `FEED_SOURCE=fixtures` (the default)
answers every source from the synthetic files in `backend/fixtures/feeds/`,
re-dated to today, and the panel shows a "Sample data" badge. The sample grid
is invented: use a cell inside latitude −20.00 to −20.30, longitude 25.00 to
25.40 (e.g. `-20.12, 25.17`; `-20.27, 25.37` is its "sea", to see a failing
feed), and any river-gauge (H) code for DWS (e.g. `X0H000`). Around it the
files repeat that grid over 20.5–25.4° E, 20.0–34.0° S (no sea there, and the
synthetic DEM's catchment inside it), so on
the seeded Sandspruit example **Attach a feed** → Area *The catchment boundary, from the map* sets up a rain
feed from its map's boundary that fetches offline too
([maps.md § Rain from the boundary](./maps.md#rain-from-the-boundary)).

Feeds run on the job worker, so with the worker running (`pnpm dev:full`)
they fetch daily on their own, and "Run now" fetches at once. Without it:

```bash
pnpm dev:feeds:run          # one tick that queues EVERY enabled feed, due or not, runs them, exits
pnpm dev:jobs:tick          # one tick: only the feeds that are due (and any other due job)
```

CHIRPS feeds read our own copy of CHIRPS here (`CHIRPS_SOURCE=mirror`, the
default with the fixtures; [architecture.md § Data feeds](./architecture.md#data-feeds)):
the committed synthetic copy `backend/fixtures/mirror/`, read inside the
`feed_fetch` job. The copy is fixed at 2026-02-09 (finals 2023–2025,
preliminary days to 2026-02-06), so fixtures mode re-dates it as the files
are re-dated: a day is final, preliminary or not out yet by the files' own
lags from today (final to 40 days back, preliminary to 3), and its values
come from a day of the copy of the same kind a whole number of the pattern's
14 days away, which holds the same values. A cell of the cover outside the
8 × 6 grid reads the repeat of its grid cell from the band the copy holds
just south of the grid. So the feeds show the values they showed reading the
files. `FEED_FIXTURE_REWRITE` doesn't reach the copy (a revision of the copy
comes from its manifest), and a live copy (`FEED_SOURCE=live`) is never
re-dated. To read CHC's files instead, as production does until the cutover,
put `CHIRPS_SOURCE=chc` in `backend/.env.development.local`; the backend's
unit and DB tests run that way unless a test sets `mirror`. The Data feeds
panel's "Rain data copied to …" line reads what the worker's tick recorded
about the copy (`mirror_copy`), so until a tick has run (`pnpm dev:full`, or
one `pnpm dev:jobs:tick`) it says the copy hasn't been checked yet.

DWS feeds read our own store of DWS gauge flow here (`DWS_SOURCE=store`,
the default with the fixtures; [architecture.md § DWS gauge records](./architecture.md#dws-gauge-records)):
each fetch first writes its window's days from the synthetic DWS page into
`gauge_record` (origin `fixtures`), then reads them, so a feed shows the
values the page gave and nothing needs seeding. To load a DWS daily table
as the operator loads DWS's reply, try the invented one:
`pnpm import:dws backend/fixtures/dws/X0H001-reply.synthetic.txt --reference SYNTHETIC`
(station `X0H001`, January–March 2010; a feed on `X0H001` with a start date
in 2010 reads it). To read the page through the fetch as production does,
put `DWS_SOURCE=live` in `backend/.env.development.local`; the backend's
unit and DB tests run that way unless a test sets `store`.

The fixtures tag each file by its bytes, as an ETag would. To watch the
re-check of cached finals CHC rewrites in place
([architecture.md § Data feeds](./architecture.md#data-feeds)), set
`CHIRPS_SOURCE=chc` (above), backfill a CHIRPS feed past 120 days back,
then set `FEED_FIXTURE_REWRITE=1` in a
gitignored `backend/.env.development.local` and restart: the finals
`backend/fixtures/feeds/chirps-rewrite.json` names (91–120 days back) are
served ×1.25 at the same URL. Files are HEADed 90 days after their last
check, so to see it at once run
`UPDATE chirps_file SET checked_at = now() - interval '91 days';` in
`pnpm dev:db:psql`, then "Run now": the History gets a `series.merged`
event naming the revision.

To try the real sources from your machine, put `FEED_SOURCE=live` in a
gitignored `backend/.env.development.local` and use real coordinates. CHIRPS
and the forecast are public; the DWS site may refuse requests from outside
South Africa (HTTP 403), which the feed shows as failing. Add
`FEEDS_CONTACT=<your email>` there too: CHC asked for a contact in the user
agent (optional locally, required on the production fetcher). The live
client keeps to about a request a second per host, as CHC asked, so a local
live fetch of a long window takes minutes, not seconds.

## Ingest

A logger gateway or a script pushes readings to `POST
/ingest/v1/series/merge` with a per-project API key
([api.md § Ingest](./api.md#ingest)). Locally, the push script stands in for
the gateway:

1. Sign in as a project's owner, open Project → **API keys**, make a key
   and copy it (it is shown once).
2. Put it in a gitignored `.env.development.local` at the repo root:
   `WM_INGEST_KEY=wm_…` (or export it). `WM_API_URL` picks another API
   (default `http://localhost:3001`).
3. Push the synthetic logger CSV (`scripts/ingest/fixture.csv`, re-dated so
   its last day is yesterday):

```bash
pnpm dev:ingest:push                                   # into flow_logger_m3s “Logger”
pnpm dev:ingest:push --kind rain_catchment_mm --name Weir --unit mm --file my.csv --keep-dates
```

A CSV is `date,value` rows (`YYYY-MM-DD`, a plain decimal or empty for no
reading), a header row and `#` comments skipped, in any order; days it
leaves out are sent as no reading (`null`, which clears a value stored for
that day: [api.md § Ingest](./api.md#ingest)). A day given twice, an impossible date
(`2024-02-31`) or a value that isn't a decimal number stops the script
before anything is sent.

The series appears on the Data tab, and History shows the merge by
`API key “<name>”`. Nothing sensitive is committed: the key lives only in
your gitignored file.

## Dam observations

What satellites saw of each traced dam (issue #604 R5,
[architecture.md § Dam observations](./architecture.md#dam-observations)),
offline: the committed synthetic Waterbodies polygons and series, no
network.

```bash
pnpm import:waterbodies   # the synthetic polygons (pnpm run setup already ran it)
pnpm seed:examples        # Sandspruit's traced dams, if not seeded yet
pnpm dev:dams:run         # tick (match, wanted list) → Waterbodies pass → WOfS pass (both fixtures) → tick (load)
```

It prints what each step did; Sandspruit's dams match all but Grootdraai
(merged: its waterbody runs downstream) and Klipdrift (none), and the
matched ones get a series to 2026-10-11 (the fixture answers DE Africa's
WFS lookup of each uid's id, then their API's series, from
`backend/fixtures/waterbodies/`). The
handover goes through `MIRROR_URL` when it names a directory of its own,
else a scratch directory under the system's temp directory, never the
committed `backend/fixtures/mirror/`. Run it again within the week and
every uid is fresh (asked within 7 days; a failed one waits a day): nothing
is asked. A week on, the pass asks each series from 60 days before its
newest date, finds nothing new, and writes no file.

The WOfS pass reads invented scenes (`backend/fixtures/feeds/wofs-sample.json`,
`backend/src/dams/observed/wofs/fixtures.ts`) for every traced dam: about
the last 400 days, a scene every 8 days or so, some dates under cloud, so
each dam gets a row per date with its wet area and the share seen. Run it
again the same UTC day and every dam is fresh (its newest scenes checked
today, as production's hourly runs do once a day): nothing is asked. With
no time limit here, the first run already read each dam's history back to
2013 (the fixture holds none that old, so those searches come back empty).

The Sentinel-2 pass (issue #624) is off by default, as in production.
`DAM_OBSERVATIONS_S2=on pnpm dev:dams:run` runs it after WOfS on invented
Sentinel-2 scenes (`backend/fixtures/feeds/s2-sample.json`,
`backend/src/dams/observed/sentinel/fixtures.ts`): the same water field at
10 m, a pass every 5 days, a band of cloud every third day, and some days
without B11 (the NDWI fallback), into `dam_observation` as source `s2`.
`DAM_OBSERVATIONS_S2=on DAM_OBSERVATIONS_S1=on pnpm dev:dams:run` adds the
Sentinel-1 radar pass after it (`backend/fixtures/feeds/s1-sample.json`,
`backend/src/dams/observed/sentinel/s1Fixtures.ts`: the same water field on
radar's 0.0002° grid, two passes every 6 days, a shadow strip every 0.1° of
longitude, and a windy day every tenth whose open water reads dry), as
source `s1`, and prints the S1/S2 agreement: how many radar days agree with
a clear Sentinel-2 view within a day, against issue #624's 85 % bar. Its
last tick loads radar only for the dams whose own agreement passes (at
least 10 pairs); `DAM_OBSERVATIONS_S1=measure` runs the pass and prints the
agreement but loads no radar, as production's measuring stage does
(architecture.md § Dam observations).

The worker's tick does the same each time it runs only with
`DAM_OBSERVATIONS=on` and a `MIRROR_URL` of its own, in a gitignored
`backend/.env.development.local`; it is off by default. Your own clip of
the real polygons loads with
`pnpm import:waterbodies <file.geojson> --dataset <label> [--bbox w,s,e,n]`
([maps.md § Waterbodies](./maps.md#waterbodies)); `FEED_SOURCE=live` in the
same file lets `pnpm dev:dams:run` read DE Africa's real series.

## Observed actual ET

FAO WaPOR's dekadal actual ET averaged over each unit's farm parcels
(issue #623, [architecture.md § Observed actual ET](./architecture.md#observed-actual-et)),
offline: synthetic WaPOR dekads, no network.

```bash
pnpm seed:examples        # the examples' units and their farm parcels, if not seeded yet
pnpm dev:et:run           # tick (wanted list) → WaPOR pass (fixtures) → tick (load into et_observation)
```

It prints what each step did. The pass reads invented dekads
(`backend/fixtures/feeds/wapor-sample.json`,
`backend/src/water-use/observed/fixtures.ts`): the last half year, a
seasonal ETa field, some dekads partly under cloud, only over the seeded
examples' synthetic catchments (a unit elsewhere gets rows with a valid
share of 0). A unit whose parcels lie on the synthetic land cover
(`pnpm import:land-cover`, which `pnpm run setup` runs) is averaged over its
cropland only (`mask` `cropland`), the rest over their whole parcels
(`parcel`). Run it again and nothing is asked: every dekad served is held.
The handover goes through `MIRROR_URL` when it names a directory of its own,
else a scratch directory under the system's temp directory, never the
committed `backend/fixtures/mirror/`.

The worker's tick does the same each time it runs only with
`ET_OBSERVATIONS=on` and a `MIRROR_URL` of its own, in a gitignored
`backend/.env.development.local`; it is off by default. The same setting
makes a unit's ET panel say the check is on (the API reads it for
`enabled`), so with it off the panel says it is off on this site.

## Reports

The report page's **Generate PDF / Email me the PDF** and Project →
**Scheduled reports** make the PDF on the server
([architecture.md § Server-side reports](./architecture.md#server-side-reports)).
Locally that needs no AWS account, just three local pieces:

```bash
pnpm dev:s3:up              # MinIO: the PDFs (API :9002, console http://localhost:9003, minioadmin / minioadmin)
pnpm dev:mail:up            # Mailpit: the emailed links (http://localhost:8026)
pnpm test:e2e:install       # once: the Chromium the worker prints with (Playwright's, shared with e2e)
pnpm dev:full               # the app + the worker, which renders
```

The worker renders in-process (`REPORT_RENDERER=inline`): it opens the dev
site's report route (`RENDER_SITE_URL`, `:7777`) in headless Chromium, signs in
with a single-use render token through the dev API (`RENDER_API_URL`,
`:3001`), waits for the page to be ready, prints it to A4 and stores it in
MinIO (`STORAGE=local`; the `water-reports` bucket is created on first use).
`pnpm dev:s3:up` also creates it if MinIO lacks it and gives it production's
lifecycle rule (`expire-reports`: objects under `reports/` expire after 7
days, infra/reports.tf), so a local PDF goes when production's would, not
only when the tick's 8-day purge or an account's erasure reaches it. It is
safe to re-run (the rule replaces the bucket's lifecycle); on a MinIO started
before this, run `pnpm dev:s3:up` once more. The MinIO console shows it
(Buckets → water-reports → Lifecycle).
All of that is in the committed `backend/.env.development`. The largest
example catchment (Sandspruit, 14 pages) renders in about 3 s. Without the
worker running a PDF stays "queued"; `pnpm dev:jobs:tick` renders it once.
Scheduled reports are queued by the worker's tick when their time comes (a
schedule never sends for a time that had passed when it was saved).

An **issued evidence pack's PDF** is made the same way
([evidence-pack.md § The PDF](./evidence-pack.md#the-pdf)): issuing a pack
queues its render, and the worker prints the pack's own page
(`/projects/:id/packs/:packId`), stores the PDF in MinIO's `water-packs`
bucket (`PACKS_BUCKET`, created on first use) under its SHA-256, and records
that hash on the pack. MinIO keeps it like any object: the production
bucket's Object Lock retention (infra/packs.tf) has no local stand-in. Without
the worker the pack's PDF stays "rendering"; `pnpm dev:jobs:tick` prints it.

## Billing webhooks

The billing webhook runs locally with the mock provider (`BILLING_PROVIDER=mock`,
the default) and the dev-only key committed in `backend/.env.development`. No
Stripe account is needed ([billing.md § Webhooks and providers](./billing.md#webhooks-and-providers)).

The quickest way through is the page: with `pnpm dev` running, open
*Plan and usage* (`/account/plan`), press *Upgrade to Pro, monthly*, and the
mock's checkout page (on the API, `:3001`) asks which outcome to simulate:
*Pays* writes the subscription through the webhook and brings you back on
Pro, *Declines* stays, *Cancels* comes back with nothing changed. *Manage
billing* then opens the mock portal, which can cancel at the period end
([billing.md § Checkout and portal](./billing.md#checkout-and-portal)).

To replay single events instead, with `pnpm dev` running, find a billing account (`pnpm dev:db:psql`, then
`SELECT id FROM billing_account;`; a person's is made on their first
`GET /account/plan`), then:

```bash
pnpm dev:billing:replay subscription-created --account <id>
pnpm dev:billing:replay subscription-updated --account <id>
pnpm dev:billing:replay subscription-updated --account <id>   # the same event id again: duplicate
pnpm dev:billing:replay subscription-deleted --account <id> --new-id
```

Each prints the API's status and answer (`applied`, `recorded`, `duplicate`,
`stale`, `conflict`, `unknown_account`, `orphan_refunded`, `orphan_skipped_old`). Without `--account`, the fixtures' placeholder
account is one that doesn't exist: a live subscription or a completed checkout answers
`orphan_refunded` (the mock "cancels and refunds" it, with no network; billing.md § The
route), anything else `unknown_account` or `recorded`. The script signs only with a `dev-only-`
key and posts only to localhost.

To grant a plan by hand (the operator's staff grant: an invoiced customer, a
founding user, Team's trial), `pnpm dev:billing:grant <email|team-id> <plan>
[--until YYYY-MM-DD] --reason "…"` (`--revoke`, `--list`; [billing.md § Staff
grants](./billing.md#staff-grants)).

## Assistant

The project assistant (issue #610) is off by default: `ASSISTANT_PROVIDER=off`
hides the chat, and no dev server needs a key. Set it in
`backend/.env.development.local` and restart `pnpm dev`:

| `ASSISTANT_PROVIDER` | What answers | Needs |
| --- | --- | --- |
| `off` (default) | nothing; the chat is hidden | nothing |
| `mock` | scripted answers and tool calls (the tests and e2e use it) | nothing |
| `ollama` | a local model through Ollama | Ollama, a tool-capable model with a raised context (below) |
| `anthropic` | a hosted Claude model through the Anthropic API (production's provider, through the model proxy Lambda; [deployment.md](./deployment.md)) | your own `ANTHROPIC_API_KEY` in `.env.development.local` (it is billed); locally it calls the API directly, since `ASSISTANT_MODEL_FUNCTION` is unset |

To run a local model:

1. Install [Ollama](https://ollama.com) and pull a model that can **call
   tools**: `ollama pull qwen2.5-coder:7b` works. `deepseek-coder` has no tool
   calling (`ollama show <model>` lists its capabilities), so it can't read the
   project and only makes things up.
2. **Raise its context.** Ollama gives every model a 4096-token context and
   cuts anything longer without saying so. The assistant's system prompt and
   tool definitions are longer than that, so a stock model reads a truncated
   prompt and answers incoherently, which looks like a bug in the assistant.
   The OpenAI-compatible endpoint the assistant uses ignores a per-request
   context, so bake it into a derived model. A file named `Modelfile`:

   ```
   FROM qwen2.5-coder:7b
   PARAMETER num_ctx 32768
   ```

   then `ollama create qwen2.5-coder-32k -f Modelfile`. At 32K the 7B model
   needs about 8.7 GB, so on an 8 GB GPU part of it runs on the CPU (slower,
   but it works); `num_ctx 16384` fits.
3. In `backend/.env.development.local`:

   ```bash
   ASSISTANT_PROVIDER=ollama
   ASSISTANT_MODEL=qwen2.5-coder-32k   # empty: qwen2.5-coder:7b, with Ollama's 4096-token context
   # OLLAMA_URL=http://localhost:11434 # the default; plain http only to this machine, https anywhere else
   ```

The backend calls `${OLLAMA_URL}/v1/chat/completions` and refuses plain HTTP
to any host but this one (`localhost`, `127.0.0.0/8`, `::1`). One model call
may take up to 5 minutes before it is cut off. A 7B model is weak at choosing
tools, so it is good for trying the panel, not for judging the assistant's
advice. Token use is counted against the project's monthly budget as with a
hosted model (Ollama reports it; without a count the backend estimates four
characters a token).

## Map

The **Map** tab (issue #288, [maps.md](./maps.md)) works on a fresh clone
with nothing else: features are drawn on a plain background, and GeoJSON
uploads, points, areas, the quaternary lookup and the dam proposals all
work. Optional pieces:

```bash
pnpm import:quaternaries    # the synthetic quaternary dataset (pnpm run setup runs it): what Calibration → WR2012 check → Propose from the map looks up
pnpm import:gauge-stations  # the synthetic gauging stations (pnpm run setup runs it): what Data → Data feeds → DWS proposes as the nearest stations
pnpm import:dam-register    # the synthetic register of dams (pnpm run setup runs it): what Dams → Proposed from the register and the map proposes capacities from
pnpm import:rivers          # the synthetic river network (pnpm run setup runs it): what Map → Layers → River network draws and proposes as rivers
pnpm dev:tiles:rivers       # or the real one: HydroRIVERS v1.0 (~110 MB download; needs ogr2ogr, sudo dnf install gdal, or docker), cut to South Africa and loaded as HydroRIVERS-v10
pnpm import:land-cover      # the synthetic cropland grid (pnpm run setup runs it): what a unit's planted-areas drawer (From land cover) sums its parcels from
pnpm import:crop-types      # the synthetic orchard and vine grid (pnpm run setup runs it): the drawer's Orchards and vines; <current.tif> --dataset <label> [--baseline <earlier.tif> --baseline-version <name>] loads your own SANLC for local evaluation (production refuses it until its terms are recorded; maps.md § Orchards and vines from SANLC)
pnpm import:evaporation     # the synthetic evaporation grid (pnpm run setup runs it): what Calibration → Evaporation from the map averages over the boundary
pnpm import:evaporation-stations  # the synthetic DWS evaporation stations (pnpm run setup runs it): what Calibration → Evaporation stations proposes as the A-pan
                            # or your own DWS reply: <stations.csv> --records <dir> --dataset <label> --source "<reply reference, date>", your own
                            # database only (DWS's permission doesn't cover evaporation records yet; maps.md § Evaporation stations)
pnpm import:map-grid        # the synthetic MAP grid (pnpm run setup runs it): what Settings' MAP from the grid reads; Map → Layers' WAAS 2007 MAP
                            # and CCWR MAP draw it in their place, said synthetic, until one is imported under its label (--dataset WAAS-SWCape-2007, Lynch-2004)
                            # or a real one: <grid.asc> --dataset <label> --source "…" [--bbox w,s,e,n]; add --out <file.json.gz> to write
                            # the cut grid for a production load instead (deployment.md § Reference datasets; maps.md § MAP grid)
pnpm import:gazetteer       # the synthetic place and farm names (pnpm run setup runs it): what the Map's search finds after the map's own layers
                            # or the real ones: GeoNames' dumps (ZA.txt, and BW/LS/MZ/NA/SZ/ZW.txt for the towns over the border), several files
                            # as one dataset, e.g. pnpm import:gazetteer ZA.txt BW.txt LS.txt MZ.txt NA.txt SZ.txt ZW.txt --dataset GeoNames-2026-10 (maps.md § Gazetteer)
pnpm dev:tiles:up           # the basemap in one step, then restart pnpm dev: starts MinIO, uploads the cached tiles and fonts if MinIO
                            # lacks them (first time: downloads the SA extract, about 1 GB at maxzoom 15, needs the pmtiles CLI on PATH),
                            # and sets PUBLIC_TILES_URL and PUBLIC_TILES_GLYPHS_URL in frontend/.env.development.local (PUBLIC_TERRAIN_URL
                            # too once the relief DEM is cached: it never downloads that); safe to re-run
pnpm dev:tiles:fetch        # re-download the tiles, then the labels' fonts
pnpm dev:tiles:fonts        # or only the fonts (Noto Sans glyph ranges, ~14 MB; no pmtiles CLI): the quaternary codes get labels with no basemap
pnpm dev:tiles:terrain      # the Relief layer's DEM (Copernicus GLO-30, ~2.2 GB at maxzoom 12; TERRAIN_MAXZOOM=11 for ~570 MB); then dev:tiles:up again
pnpm dev:tiles:water        # tracing a dam's data (JRC Global Surface Water occurrence, ~100 MB of downloads; GDAL or docker); then WATER_URL in backend/.env.development.local
pnpm dev:tiles:status       # what is cached and what MinIO serves
```

**Delineate** on the Map needs a DEM on the backend (`DEM_URL`, empty in
the committed `backend/.env.development`). Put
`DEM_URL=fixtures/dem/synthetic-dem.pmtiles` in
`backend/.env.development.local` for the committed synthetic one (invented
terrain: Enter coordinates 20.7428741, −33.5396777 for its outlet), or
`DEM_URL=http://localhost:9002/tiles/terrain.pmtiles` after
`pnpm dev:tiles:terrain` for the real one, and restart `pnpm dev`
([maps.md § Delineation](./maps.md#delineation)).

**Trace a dam** needs water occurrence data on the backend (`WATER_URL`,
empty in the committed file). Put
`WATER_URL=fixtures/water/synthetic-water.pmtiles` in
`backend/.env.development.local` for the committed synthetic raster
(invented water: Enter coordinates −33.6724971, 21.3191414 for its dam), or
`WATER_URL=http://localhost:9002/tiles/water.pmtiles` after
`pnpm dev:tiles:water` (JRC Global Surface Water; GDAL, or docker for its
image), and restart `pnpm dev` ([maps.md § Assisted
drawing](./maps.md#assisted-drawing)).

The fonts come from the Protomaps `basemaps-assets` repository at a pinned
commit (`TILES_FONTS_REF` overrides it), cached in
`~/.cache/water-management-tiles/fonts/` and uploaded to MinIO under
`tiles/fonts/` with their licence (`OFL.txt`). With
`PUBLIC_TILES_GLYPHS_URL` empty (the committed default) the map draws no
names and fetches no fonts. The **Quaternary catchments** and **River
network** layers work with neither: they draw the synthetic outlines and
reaches and list them beside the map.

The synthetic quaternaries are six invented cells in region Z covering 21.0–21.75° E,
33.5–34.0° S: a boundary there (the e2e spec's, `e2e/support/map.ts`) gets a
proposal; anywhere else says no quaternary contains the point. The
synthetic gauging stations (`Z1H001`–`Z1H005` and a reservoir `Z1R001`) sit
round the Sandspruit example's outlet, so its Data → Data feeds →
**Attach a feed** → DWS lists them nearest first; a real station list loads
the same way once its licence allows ([maps.md § Gauging-station
dataset](./maps.md#gauging-station-dataset)).

To see a map without uploading anything, open the **Sandspruit** example
(`pnpm seed:examples`; analyst@ owns it, demo@ views it; a database seeded before the map existed keeps its map-less examples until `pnpm dev:db:reset` and a re-seed) and its **Map** tab: an
invented boundary, a parcel and a dam for each farm (linked to its
hydrological unit, each parcel drawn to the unit's modelled area), the two
gauges and the four streams, all inside the synthetic quaternaries
(`backend/scripts/examples/map.ts`). As analyst@, **Use … km²** on a parcel
proposes the area the model already has, and the WR2012 check's **Propose
from the map** finds a quaternary. On **Dams**, **Proposed from the register
and the map** proposes, for most units' dams, an invented registered dam's
capacity (the synthetic register sits a few hundred metres from the seeded
dams; Bosrand's is 1.5 km off, so none) and the dam polygon's area; as
analyst@, **Use** saves one value and History names its source. Real DWS/WR2012
data is loaded the same way from your own download ([maps.md § Quaternary
dataset](./maps.md#quaternary-dataset)); never commit it. The DWS register of dams is
blocked until its licence is confirmed ([maps.md § Sources](./maps.md#sources)).

## Import the client catchment (demo data)

The client workbooks live outside the repo in `../project-water-management-source/Original/` (never committed). The
quickest route is the demo seed. It runs `seed:examples`, extracts the client
workbook into `data/` (also gitignored), then imports it as a project with one
run for the local demo user (details in `scripts/wbt-import/README.md`):

```bash
python3 -m venv .venv && .venv/bin/pip install openpyxl
pnpm seed:demo
```

The seed uses `$PYTHON` if set, else the checkout's `.venv/bin/python`, else
`python3`.

The seed imports every b023 workbook in `Original/` that isn't the blank template, each
as its own project.
A project is named from its workbook's file name, the part before
`_WBT_b023` with its CamelCase split, and extracted into
`data/client-<name>-app/`; both are worked out when the seed runs, since the
file names name the clients and never appear in the repo. Set
`WBT_CLIENT_WORKBOOK=/path/to/workbook.xlsm` to import just one. Running the
seed again makes no copies: a client project the demo user already owns
under the same name is skipped (`import:project --skip-existing`), and so
are the example catchments once they exist (all three: a partial set stops
the seed with a message, since they're linked by a team, shares, farmers and
an application). It never updates a project either: to reload one from a
changed workbook, delete it in the app (or `pnpm dev:db:reset` for a clean
database) and seed again.

**The fixed workbooks.** The source repo also keeps a fixed copy of each client
workbook, in `../project-water-management-source/Fixed/workbooks/`: the
original with the review's formula fixes applied (the findings this repo's
[engine-audit.md](./engine-audit.md) and [model.md §3](./model.md) describe),
recalculated, and checked column by column against the engine (that repo's
`Fixed/README.md` and `Fixed/VERIFICATION.md`). Load them with

```bash
pnpm seed:demo:fixed
```

which imports each `*_FIXED_recalculated.xlsx` there as `<Name> (fixed)`, into
`data/client-<name>-fixed-app/`, beside the original's project; the
per-workbook settings below apply to both. Expect the two to load almost the
same model: the app reads only a workbook's inputs (the network, areas, crops,
rain and flow records, transfer rules) and computes everything itself with
the corrected methods, so formula fixes don't reach it. What does reach it is
a fix to an input, such as a client's decision to start the record later.

A b023 gauge column need not measure the modelled catchment itself, so by
default the seed imports it as a reference gauge (`--gauge-as-reference`)
rather than as observed flow. Per-workbook settings live beside the workbooks, in
`../project-water-management-source/wbt-import.<Prefix>.env`, `<Prefix>`
being the file name before `_WBT_b023` (outside the repo, because they are
client data): for example, the gauge-scaling options
(`scripts/wbt-import/README.md`):

```bash
WBT_GAUGE_SCALING_FROM=YYYY-MM-DD
WBT_GAUGE_SCALE_FACTOR=F
```

and, for a workbook with units that pump straight from the river, to
import the units the importer flags as probable run-of-river with the
run-of-river supply rule (issue #54, 2c/2d; off unless set; the in-app
**Import workbook** review has the same option as its *River pumping
units* checkbox, [ui.md](./ui.md#import-a-workbook)):

```bash
WBT_RUN_OF_RIVER=1
```

and, for a workbook whose gauge is the modelled catchment's own record, to
import the gauge as observed flow, apply a settings patch kept beside the workbooks (an
areal rainfall correction from an independent MAP, the calibration window and
flow series; [model.md §2.4g](./model.md#24g-areal-rainfall-correction-engine--1130))
and fit GR4J to the gauge before the initial run
([model.md §2.10b](./model.md#210b-automatic-calibration-engine--050-issue-4-phase-4),
"Fit at import"):

```bash
WBT_GAUGE_AS_REFERENCE=0
WBT_SETTINGS=wbt-import.<Prefix>.settings.json
WBT_FIT=1
```

A transfer the workbook leaves switched off ([model.md §2.6a](./model.md)) is
set by a transfer patch beside the workbooks, applied before the fit:

```bash
WBT_TRANSFERS=wbt-import.<Prefix>.transfers.json   # [{ "from": "<unit>", "to": "<unit>", "set": { "enabled": true, "maxRateM3s": … } }]
```

Details are in `scripts/wbt-import/README.md`.

Then sign in at http://localhost:7777 as `demo@example.com` / `demo-password`.
These are local-only values: the user exists only in your docker Postgres.

To do the steps by hand, or to import another workbook for your own account:

```bash
.venv/bin/python scripts/wbt-import/extract_project.py "../project-water-management-source/Original/<client workbook>.xlsm" data/client-catchment
pnpm import:project "$PWD/data/client-catchment/project.json" --email you@example.com --name "Client Catchment"
```

This writes `data/client-catchment/project.json` (settings, model, input series) and
`data/client-catchment/expected.json` (the workbook's own results, used by the
engine's regression test). The workbook must have been calculated and saved in
Excel, because the importer reads cached values. Options are documented at the
top of each script in `scripts/wbt-import/`. `import:project` creates the
project for an existing user (`--password` also creates the user; local demo
only; `--run` also stores one model run). Open the project, press **Run**, and compare the Shortfalls table with the workbook's
`[Shortfalls]` sheet.

A project downloaded from the app (**Download project (JSON)** on its
Overview, i.e. `GET /projects/:id/export.json`) has the same shape, so
`pnpm import:project <downloaded>.json --email …` copies it into another
installation ([api.md § Export](./api.md#export)).

**Or import in the UI**, with no script and into any account: on the project
list, choose **Import project file (.json)**, pick the `project.json` (from
the workbook importer or a download), check the preview (name, team, what's
in the file), tick *Run the model after importing* if you like, and import.
It's the same code path as `import:project` (`POST /projects/import`,
[api.md § Import a project file](./api.md#import-a-project-file)), and it's
how a catchment gets into production ([deployment.md](./deployment.md#getting-a-catchment-into-production)).

**Or import the workbook itself in the UI**, with no Python at all: choose
**Import workbook** on the project list and pick the `.xlsm` (or
`.xlsx`). It's read in the browser, in a Web Worker, with progress per sheet
and Cancel; then the review shows what's in it, the importer's notes (with
warnings marked), the **unmapped report** (what couldn't be carried across as
the workbook meant, with sheet, cell and element), and, if the workbook has a
gauge column, the gauge-as-reference option with its optional scaling date
and factor (the same as the Python's `--gauge-as-reference`,
`--gauge-scaling-from` and `--gauge-scale-factor`). Import, optionally with a
first run, and open the project. The TypeScript and Python importers give the
same `project.json` for the same workbook and options
([scripts/wbt-import/README.md](../scripts/wbt-import/README.md#the-typescript-port-in-browser-import)).
A large workbook reads in a couple of seconds.

A large workbook takes a minute or so to read with the Python script. It uses
openpyxl's read-only mode, so memory stays bounded.

### Which rules keep water for the EWR

A run keeps water in the river for the EWR only through four rules, and all
four are off by default; neither importer switches one on (issue #507). The
ones that keep the EWR itself (not a set flow) run only in a scenario (issue
#523 B4, [scenarios.md § The EWR-keeping rules](./scenarios.md#the-ewr-keeping-rules-are-a-scenarios-issue-523-b4)):
a save refuses them, migration 220 switched off the stored ones and a
baseline run drops them, so a baseline run *reports* the EWR and releases
nothing for it. The rules:

1. a dam's release rule **Pass inflow** (`damReleaseRule: 'passInflow'`;
   with no monthly amounts it keeps the EWR required at the unit, with
   amounts a set flow),
2. a unit's **hands-off flow** (`handsOffM3Day`, and/or `handsOffEwr` to keep
   the EWR),
3. a river off-take's hands-off flow (a river transfer's `handsOffM3Day` /
   `handsOffEwr`),
4. the drought restriction rule's **EWR trigger**
   (`settings.droughtRestriction.ewrTrigger`).

To see which are on in a project, including the client's in production:

1. Open the project and choose **Download project (JSON)** on the Project tab
   (any member can, viewers too; `GET /projects/:id/export.json`). It reads
   the stored model as you, through the app, so nothing touches the database
   directly. Save a client project's file as
   `data/client-catchment/export.json` (gitignored), never anywhere tracked.
2. Run:

   ```bash
   pnpm list:ewr-rules data/client-catchment/export.json
   ```

It prints one line per rule switched on, with where it is (the unit, or the
off-take's two ends), what it keeps (the EWR, a set flow in m³/day by
water-year month, or the larger of the two) and, for a rule the run ignores
as stored (on a unit without a dam, on a dam transfer, a switched-off
transfer, 0 in every month, a trigger site that isn't an EWR gauge), why.
A rule that keeps the EWR is marked `[scenario only]`, and the first line
counts them: in a Download project (JSON) export there should be none (a
baseline never holds one from 220); a scenario run's inputs can. With none
on it says so: a run keeps nothing in the river for the EWR. Add
`--json` for the list as data. The importer's `project.json` works the same
way. It reads the file only (no DB, no server; the engine's
`ewrReleaseRules`, `packages/engine/src/reserve/ewrReleaseRules.ts`).

## Multiple projects and teams

Each catchment is its own project. Create "Place A", "Place B" and "Place C"
from the project list. **Copy** duplicates a project's model and input series
(not its runs), which is the quickest way to start a what-if variant.

The project list groups projects by owner: **Personal**, one group per team
you're in, and **Shared with me** (projects shared with you directly). Filter by
owner, search by name/description/team and sort by last update or name; the
filters live in the URL (`/?owner=team:<id>&q=…&sort=name`), so Back and shared
links keep them. `/?new=1` opens the New project dialog. Each row shows how
far its data reaches, when it last ran and, once a run is published (Runs
tab), "published <date>".

**Teams** (header → Teams, `/teams`) own catchments together: team admins are
owners of every team project, members are editors and viewers are read-only.
Create a team, add colleagues by the email they registered with, and pick the
team when creating a project, or move an existing one from its Overview tab
(owners only). The Overview tab also shows a setup checklist (network → crops
& areas → rainfall and flow data → evaporation/EWR settings → run) that ticks
off as the catchment is filled in.

With the seeded demo data, `demo@example.com` is admin of the team "Demo
Catchment Consultants" and `analyst@example.com` is a member.

## Running pieces individually

```bash
pnpm dev:run:frontend       # frontend only
pnpm dev:run:backend        # backend only
pnpm dev:run:worker         # background-job worker only (see Background jobs)
pnpm dev:jobs:tick          # one job tick, then exit
pnpm dev:feeds:run          # fetch every enabled data feed once (fixtures by default), then exit
pnpm dev:db:status          # is Postgres up?
pnpm dev:db:logs            # follow Postgres logs
pnpm dev:db:psql            # psql as the owner role, on this checkout's dev database
pnpm dev:db:down            # stop Postgres (data is kept in the docker volume)
pnpm dev:db:reset           # drop and recreate this checkout's dev database only, then migrate (stop its pnpm dev first)
pnpm dev:docker:wipe        # DELETE both docker volumes: every checkout's databases and MinIO's data (see Common issues)
```

## Checks and tests

```bash
pnpm check                  # typecheck all workspaces
pnpm test                   # unit tests (engine, frontend, backend) with no DB
pnpm test:backend:db        # API + RLS tests and catalogue guards (water_test DB; water_test_w<tag> in a worktree); reports/render.db.test.ts renders a real PDF (skips, saying so, without MinIO) and reports/render.origin.db.test.ts drives Chromium (skips without it); under CI both fail instead of skipping (testing.md)
pnpm test:e2e               # Playwright end-to-end (own water_e2e DB, servers on :3101/:7801; per-worktree slot elsewhere; server-report.spec.ts needs dev:s3:up + dev:mail:up, alerts-mailpit.spec.ts dev:mail:up)
pnpm test:engine            # engine only; client catchment regression tests run when the data/ fixtures exist
pnpm check:i18n             # what has no Afrikaans yet, and any stale translation; fails if the sheet (docs/i18n/af-translation-sheet.md) or the message id list is out of date, or a translation is stale, or Afrikaans (an offered language) has a site or email string with no words
pnpm gen:i18n:sheet         # rewrite it after adding or changing a message, or landing an Afrikaans translation
pnpm gen:i18n:stamp <id>    # re-stamp a glossary translation from the current English, once the translator has re-checked it
```

**Afrikaans locally.** Pick "Afrikaans" on the sign-in page, the farm view
or the account page. The words, `<html lang>`, dates and numbers all turn
Afrikaans (a decimal comma), and an account or invite in Afrikaans gets its
emails in Afrikaans in Mailpit ([ui.md § Language](./ui.md#language)).

The client catchment regression data comes from the import step above
(`expected.json`) and from the extractors in `scripts/wbt-import/`, all written
under `data/`. The engine's client suites and the pan-sensitivity smoke test
read `data/client-catchment`; `pnpm seed:demo` extracts to
`data/client-<name>-app/` instead, so point them at the right extract with
`WBT_CLIENT_CATCHMENT_DIR="$PWD/data/client-<name>-app" pnpm test:engine`
(absolute: a relative path resolves against the workspace the tests run in).
Without them, the
workbook-comparison tests skip with a message, and the committed synthetic
fixtures still run.

## Building

```bash
pnpm build                  # frontend/build (static) + backend/dist/lambda.mjs
```

## Common issues

**`pnpm dev:db:up` fails: port 5434 in use**
: Another container or Postgres is on 5434. Stop it, or change the published
  port in `docker-compose.yml` together with both URLs in a local
  `backend/.env.development.local`.

**`password authentication failed for user "water_app"`**
: The docker volume was created before `dev/postgres/00-roles.sql` existed (the
  init scripts only run on an empty volume). Run `pnpm dev:docker:wipe`, then
  `pnpm run setup`. That deletes every checkout's databases and MinIO's data,
  for every session on this machine, so check no other checkout needs them
  first. `pnpm dev:db:reset` can't help here: it recreates one database, and
  the role is the server's.

**`refusing to migrate: applied migrations are forward-only`**
: This checkout's dev database applied a migration file that has since
  changed or gone (an edited file, or a branch that renumbered one). Put the
  file back if the edit was yours; otherwise `pnpm dev:db:reset` drops and
  recreates this checkout's database alone (`water`, or a worktree's
  `water_w<tag>`) and migrates it, leaving every other checkout's alone. It
  prints the database it reset, and refuses while this checkout's `pnpm dev`
  or worker is connected.

**Everything returns 404 for a project that exists**
: Working as intended. Under RLS, a project you are not a member of is
  invisible. Sign in as a member, or have an owner add you.

**Session lost on every request / CORS errors**
: `ALLOWED_ORIGINS` must include `http://localhost:7777` exactly, and the
  frontend must call the API with `credentials: 'include'`.

**No email arrives in Mailpit**
: Check `pnpm dev:mail:status`, and the backend console for
  `{"event":"mail_send_failed","kind":"verify","error":"Error","code":"ESOCKET"}`
  (Mailpit isn't up; the line names the email's kind and the error code, never
  the address or subject). Reset and
  verification emails go out at most once a minute per address, so a quick
  second request is silently skipped.

**A PDF stays "queued", or fails**
: The worker isn't running (`pnpm dev:full` or `pnpm dev:jobs:tick`). "The PDF
  could not be stored" means MinIO isn't up (`pnpm dev:s3:status`, then
  `pnpm dev:s3:up`). "The report could not be rendered (the browser failed)"
  usually means Playwright's Chromium isn't installed
  (`pnpm test:e2e:install`). The worker's console has the details.

**Issuing an evidence pack fails with a server error**
: Issuing stores the pack's reproduction bundle in MinIO, in the same step:
  without MinIO nothing is issued (`pnpm dev:s3:status`, then
  `pnpm dev:s3:up`, and issue again). The backend's console has the details.

**Port 7777 or 3001 already in use**
: The frontend port is fixed at 7777. The backend respects `PORT`.

## Next step

When the client wants to use it online, see [deployment.md](./deployment.md)
and [plan.md Phase 6](./plan.md#phase-6-deploy-to-aws).
