# Architecture

A web app for daily catchment water-balance modelling. It replaces the client's
**Water Balance Tool b023** Excel workbook ([model.md](./model.md)). Each
**project** is one catchment. Users keep as many projects as they need and
share each one with per-project roles.

## System

```mermaid
flowchart LR
  subgraph Browser
    UI[SvelteKit static app<br/>forms · uPlot charts]
    EB[engine<br/>instant what-if runs]
    UI --- EB
  end

  subgraph AWS["AWS (Phase 6: deployed, minimal tier)"]
    CF[CloudFront + WAF<br/>icwbt.jaredhoward.com]
    S3[(S3<br/>static build)]
    L[Lambda · Hono<br/>Function URL]
    EL[engine<br/>stored runs]
    DB[(RDS PostgreSQL 17<br/>private subnets)]
    Q[[SQS jobs<br/>+ DLQ]]
    T[EventBridge<br/>every 5 min]
    W[Worker Lambda<br/>background jobs]
    FQ[[SQS fetch-requests<br/>ingest-results]]
    FL[Fetcher Lambda<br/>no VPC, no DB]
    RQ[[SQS render-requests<br/>render-results]]
    RL[Renderer Lambda<br/>container, Chromium<br/>no VPC, no DB]
    RB[(S3 reports<br/>private, 7 days)]
    IT[EventBridge<br/>daily per product]
    IL[Mirror ingest Lambda<br/>container, Python<br/>no VPC, no DB]
    MB[(S3 mirror<br/>Zarr v3, versioned)]
    L --- EL
  end
  SRC[(CHIRPS · GEFS · DWS<br/>public sources)]

  UI -- "GET /*" --> CF --> S3
  UI -- "/api/* (cookie)" --> CF -- "+ shared-secret header" --> L
  L -- "SQL as water_app<br/>RLS per request" --> DB
  L -- "wake-up" --> Q --> W
  T --> W
  W -- "SQL as water_app<br/>RLS as the job's acting user" --> DB
  W -- "fetch request" --> FQ --> FL
  FL -- "HTTPS (range reads)" --> SRC
  FL -- "parsed days (untrusted)" --> FQ
  W -- "render request (token)" --> RQ --> RL
  RL -- "opens the report route<br/>(render session)" --> CF
  RL -- "PDF" --> RB
  L -- "302: CloudFront signed URL" --> UI
  CF -- "/reports/* (signed URLs, OAC)" --> RB
  IT --> IL
  IL -- "HTTPS (whole files, polite)" --> SRC
  IL -- "Zarr chunks + manifest" --> MB
  W -. "reads the copy (Round 2, issue #604)" .-> MB
```

Locally the same pieces run as `vite dev` on `:7777`, a Node server
(`@hono/node-server`) on `:3001`, and Postgres 17 in docker on `:5434`
(plus Mailpit, which catches all email, and MinIO, which holds report PDFs;
the background-job worker is an opt-in Node process, `pnpm dev:run:worker`,
polling the same Postgres and rendering reports in the local Chromium, and
data feeds read synthetic fixture files, never the internet). The
browser calls the backend directly on `:3001` (CORS with credentials). In
production, CloudFront serves the site and **proxies `/api/*` from the same
origin**, so the session cookie is first-party.

## Workspaces

| Path | Package | What it is |
| --- | --- | --- |
| `packages/engine` | `@water-management/engine` | **The model.** Pure TypeScript with no I/O, no DB and no DOM. `runModel(ModelInput): ModelOutput`, plus the shared types (`project.ts`) for projects, model data, series and run outputs. Imported as source by both apps. Subpath exports: `/calendar` (only the pure date helpers, `src/calendar.ts`, for code that must not pull in the model, such as the fetcher Lambda) and `/testing`. |
| `backend` | `@water-management/backend` | Hono API: auth (incl. password reset, email verification, invites — email via `src/mail/`: Mailpit locally, SES in prod), projects, teams, members, the model document, series, runs, run comparison and CSV/JSON export. `src/app.ts` builds the app; `server.ts` (local, loads dotenv) and `lambda.ts` (AWS) are the entry points. esbuild bundles `lambda.ts` into `dist/lambda.mjs`. A third entry, `lambda-migrate.ts`, is the production migrate Lambda: it sets up `water_app` and applies the migrations as the schema owner, and loads the map's allowed reference datasets from the private reference bucket (`geo/referenceLoad.ts`, `load-reference.yml`, [deployment.md § Reference datasets](./deployment.md#reference-datasets)), runs the operator's named owner actions (`ops/ownerActions.ts`: `billing-grant`, `billing-revoke`, `billing-grants`, `billing-account`, `billing-report`, `authority-confirm`; ids only from the `billing-admin.yml` workflow, [deployment.md § Owner actions](./deployment.md#owner-actions)), and runs the fixed, named read-only production checks (`checks/readOnlyChecks.ts`, a `{ check }` event, [deployment.md § Read-only production checks](./deployment.md#read-only-production-checks)). `src/jobs/` is the background job queue ([§ Background work](#background-work)); its entries are `jobs/worker.ts` (local, loads dotenv) and `lambda-worker.ts` (AWS). In Lambda, the API, worker and migrate entry points first read their secrets (session key, `DATABASE_URL`, …) from their own Secrets Manager secret, once per cold start, never from environment variables (`src/config/runtimeSecrets.ts`, [security.md § Runtime secrets](./security.md#runtime-secrets)); locally they come from `.env.development`. |
| `backend/migrations` | none | Plain SQL migrations, applied by `backend/scripts/migrate.ts`. |
| `frontend` | `@water-management/frontend` | SvelteKit 3 (Svelte 5) as an SPA: `adapter-static` with a fallback `index.html`, `ssr = false`, `prerender = false`. Served as static files, and all data comes from the API. CloudFront serves `index.html` for extension-less paths so deep links work (`spa_rewrite`; a missing file gets a 404 page, infra/README.md). A client navigation commits only once the new page's stylesheets have loaded: Vite's preload helper (8.3.4 and later) holds every call for a chunk until its CSS arrives, so SvelteKit's second loader call waits too (help.spec.ts pins it with a slowed stylesheet; [upstream/sveltekit-css-before-render.md](./upstream/sveltekit-css-before-render.md)). Back and Forward return the window to where it was on that entry, held while the page builds again (`lib/nav/backScroll.ts` on `lib/nav/scrollHold.ts`, the one scroll hold the `#anchor` landings share and yield to it), since SvelteKit 3 skips that for `reset: false` steps. The root layout frames a signed-in person's pages in `lib/components/layout/AppShell.svelte` (a sidebar from 900 px, a slim bar on phones; a page adds its own navigation through `layout/sidebar.svelte.ts`); the farmer view and the sign-in pages have their own frames ([ui.md § App shell](./ui.md#app-shell-and-account-menu)). |
| `e2e` | none | Playwright specs. They run locally against their own `water_e2e` DB and servers on `:3101`/`:7801` (a worktree gets its own slot: `e2e/support/env.ts`); CI runs them as 14 shards. |
| `scripts/wbt-import` | none (Python 3.14 + openpyxl) | Reads a b023 `.xlsm` into `project.json` and regression fixtures, written under `data/` (gitignored). |
| `infra` | none | Terraform: S3, CloudFront, WAF, security headers, the API Lambda + Function URL, the migrate Lambda and the job worker Lambda (all in a VPC; the worker's SQS queue, DLQ and 5-minute schedule in `jobs.tf`), RDS PostgreSQL 17 in private subnets, SES, ACM, Route 53, the map's tiles bucket (served at `/tiles/*`) and private reference bucket (`map_data.tf`), budget and alarms. Written and tested plan-only; not applied yet ([deployment.md](./deployment.md)). |

## Why one engine in two places

The same `runModel` runs:

- **in the browser**, for instant feedback while editing (a full run of a multi-decade,
  multi-farm catchment takes milliseconds). Nothing is saved. Automatic
  calibration (`engine/src/calibrate`) runs there too, in a Web Worker
  (`frontend/src/lib/calibration/autocal.worker.ts`): about a minute of model
  runs on the input from `GET /projects/:id/model-input`, with the unsaved
  Settings form in place of the saved settings. It fills the form and never
  saves. The Data tab reads the same input, on demand, for each area's rain
  used under its rainfall station (issue #553, `series/derivedRain.ts`, the
  engine's `stationAreaRain`, a chunk of its own loaded when a row opens, a
  grouped CSV is built or Preview all data opens). The uncertainty ensemble (issue #4 phase 9, [model.md §2.10e](./model.md#210e-uncertainty-bands-engine--0260-issue-4-phase-9))
  runs in the same worker: hundreds of full `runModel`s on a run's own input
  (`GET …/runs/:runId/model-input`), with options the server resolved and a
  seed the database drew; the server re-runs a few members before storing
  the result (`POST …/uncertainty/:uid/result`). The Yield panel's instant
  preview (issue #73) runs one firm-yield search in the preview worker
  (`frontend/src/lib/preview/engine.worker.ts`, WP-1.17's worker) on a run's
  own input, never stored; the `yield` job's result is the stored one
  ([ui.md § Yield](./ui.md#yield-wp-36)).
  **Preview** on Settings and the model save bar (issue #284) runs the model
  in the same worker twice, on the last run's own input and on it with the
  unsaved edits laid over it (`lib/preview/overlay.ts`), and shows the
  difference; nothing is stored ([ui.md § Project workspace](./ui.md#project-workspace)).
- **in the backend**, for `POST /projects/:id/runs`. The backend loads the
  project as `water_app`, runs the engine, and stores the input snapshot,
  summary and output series, and the input series themselves, once per
  distinct content per project (`series_blob`, 021). Stored runs are what
  users share and compare. `loadRunInput(db, runId)`
  (`backend/src/runs/execute.ts`) rebuilds a stored run's exact input, so a
  run can be recomputed later whatever happened to the live project since:
  the base a scenario applies its overrides to (roadmap WP-3.2), and the
  input the uncertainty ensemble runs on. Runs saved before 020 kept only
  hashes of their series and can't be rebuilt that way
  ([data-model.md § Stored run inputs](./data-model.md#stored-run-inputs-021_series_blobsql)).

Because the engine is pure and deterministic, there is only one implementation
to test (invariant tests, plus the client catchment regression suite with its
documented departures from the workbook, [engine-audit.md](./engine-audit.md)),
and the browser and the stored result can never drift apart. Every run records `ENGINE_VERSION`.

## Code splitting (frontend)

SvelteKit already gives every route its own chunk. The catchment workspace
(`routes/projects/[id]`) is split further, because it carries most of the app:
only the Overview tab (the default view) ships in the route's chunk, and each
other tab (Network, Crops & demand, Transfers, Data, Model settings, Calibration,
EWR, Outputs, Hydrological units, Runs & results, Scenarios, History, Map) is a dynamic `import()` of its component, as are the two
on-demand dialogs (Add data, and the Data tab's series preview) and the two
Reserve rule-table panels (engine ≥ 0.21.0: the Settings editor, loaded once
the project has a table, and the EWR page's compliance panel, loaded for a
run that has a report), and the Runs & results human-impact tables (engine ≥ 0.22.0:
`runs/HumanImpactTables.svelte`, loaded for a run with land cover, boreholes or other
water users). The Map tab loads its map component as one more chunk, and its Start from the map and Upload map file sheets each as one when opened; the map component loads MapLibre (and the PMTiles reader, with a basemap) only when the map is drawn, measured against a ceiling of their own (issue #288, [maps.md § CSP and bundle](./maps.md#csp-and-bundle)). Inside the Overview, the flow chart,
Supply by farm and the owner's Share links panel are their own chunks too, so
the route's chunk stays under its 42 KB budget (the Share links split made
room for the section header, issue #17). The compare page loads its daily overlay and, only when a side
is a scenario run, its Scenario overrides section the same way. The project list's empty state loads
the example catchment it can start from (`projects/example.ts`, ~25 KB gzip of
invented rainfall and flow, issue #286) only on hover, focus or press of
**Start from an example**. uPlot and the
engine code the tabs use land in shared chunks that load with the first tab
that needs them.

- `lib/components/common/lazy.ts` memoises each loader, so a hover prefetch,
  the render and a later remount share one request, and a remount renders at
  once. A failed import isn't kept, so a later call runs the loader again,
  but that almost never helps (below).
- `lib/components/common/Lazy.svelte` renders the standard `LoadState` while
  the chunk loads, then the component through a typed snippet, so the tab's
  props are still type-checked. A failed download renders `ChunkFailed`.
- **A chunk that fails to download offers a reload, never "Try again"**
  (`common/ChunkFailed.svelte`, the chosen behaviour since 2026-09-26). A
  browser records a module script that failed to fetch in the page's module
  map and fails every later `import()` of that URL at once, for the life of
  the page (checked in Chromium), so re-running the import can't recover. A
  cache-busting retry can't either: the URL is the hashed file name Vite
  compiled into the loader, the chunk's own imports keep theirs, and after a
  deploy the old files are gone. Only a reload, which fetches the current
  `index.html` and its chunk names, gets a working copy. The message says
  what failed and offers **Reload page**; nothing reloads by itself, so a
  chunk that is really gone can't cause a reload loop. With unsaved changes
  the message says so ("save them first, or the browser will ask before the
  reload discards them"): the reload is a plain `location.reload()`, which
  meets the leave guard's reload prompt (`lib/nav/leaveGuard.ts`: the
  browser's own box, the one place it shows), so nothing is dropped
  without it. A page reports unsaved changes to it with
  `provideUnsaved()` (`common/chunkFailed.ts`, a Svelte context; nested
  providers combine): the workspace page gives its model editor's and
  project details' `dirty`, a scenario's override editor its own. (In-app
  navigation away from unsaved work is the leave guard's, registered
  separately with `guardUnsaved`, `lib/nav/unsaved.ts`; docs/ui.md
  § Leaving with unsaved changes.) Users: `Lazy`, the project list's
  import dialog, the workbook reader in that dialog, Overview's alert email
  settings, the printable report's human-impact tables (it waits for them
  before it is ready), the run's workbook download (the alert sits below
  the Download menu), the account's data download, the verify-email banner
  (said in the banner's place, since an unconfirmed address holds back
  pending invitations) and the root layout's language catalogue. On a
  translated page the wording is the page's: `ChunkFailed` takes `text` and
  `reload` already worded with `t()` (the account page), or the layout words
  `msg()` messages through the i18n module when the page loaded it (the
  banner's failure; English on the workspace). `ChunkFailed` itself stays
  off the i18n module, so the workspace never loads it.
  `e2e/tests/lazy-chunk.spec.ts` blocks each chunk and pins the message, the
  prompt with unsaved edits, and the recovery by reload.
- The open tab's chunk starts downloading alongside the project data, and a
  tab link warms its chunk on hover or focus, so switching tabs rarely shows
  the loading state.

The project list (`routes/+page.svelte`) loads its import dialog
(`components/import/ImportProjectDialog.svelte`, with the preview, the
workbook review and the engine's series provenance and kinds code they use:
18 KB gzip) the same way, without `Lazy`: hovering or focusing either import
button warms the chunk, and a press opens the dialog as soon as it is there,
with no loading state (the button keeps focus, so Escape returns to it). If
the download fails the page says so and offers a reload (`ChunkFailed`,
above). Home's first
load fell 81.5 → 65.5 KB gzip (2026-09-26); the total rose 2 KB (889.4 →
891.5), the cost of the extra chunks. `components/import/homeSplit.test.ts`
fails if the page, or anything it imports statically, reaches the import
components or the spreadsheet code again.

Help tooltips (`components/help/HelpTip.svelte`) don't import the help text
either. The text is in modules of its own, each its own chunk:
`lib/help/tips.ts` (each entry's term, short text, units and field keys:
10 KB gzip), the glossary's articles (`lib/help/articles.ts` and one
`articles-<topic>.ts` per split topic, joined by `content.ts` for the /help
pages), the guides (one `guides-<group>.ts` per contents group, joined by
`guides.ts`; [ui.md § Help](./ui.md) has the split) and `lib/help/farmer.ts`
(the farm view's words, whole: 2 KB); a tip never loads the articles or the
guides. The first HelpTip
starts fetching the tips when its module loads, off the page's critical path,
and every HelpTip shares them; until they arrive a tip renders nothing, as it
does for an unknown key. A tip never loads the long text (it was one 42 KB
chunk, the largest page chunk, until 2026-09-26), and /farm/words loads only
`farmer.ts`; only the /help pages load everything. `lib/help/content.test.ts`
keeps HelpTip off `content.ts` and `articles.ts` and the text modules free of
run-time imports. Splitting costs ~3 KB of total (smaller chunks compress
worse), the price of a tip fetching 10 KB instead of 42.

The farmer pages' words ship with the code that shows them (issue #9, WP-2.5;
[ui.md § Language](./ui.md#language)). Each message is its English, written
at its call (`t('Your dam')`), so there is no English catalogue: it was one
11 KB gzip chunk that every translated route (sign-in, account, farm, `/share`)
downloaded whole, with each key written twice (in the catalogue and at the
call). Now a route carries only its own words: first loads measured 6–9 KB
lighter (farm page 97.9 → 91.8 KB, farm list 79.4 → 71.5, sign-in 71.5 →
63.0, account 71.6 → 63.8, `/share` 74.3 → 65.7, sign-up 74.3 → 66.3). The
total barely moves (969.8 → 968.4 KB): the keys are gone, but the English
now compresses in many small chunks instead of one. The message code
(`lib/i18n/locale.svelte.ts`, 1.3 KB) still loads only on the translated
routes, and the Afrikaans catalogue only for someone who picks it; the list
of every message id (`messages/ids.generated.ts`) is read only under
`import.meta.env.DEV`, so the build keeps just its count.

The build targets ES2022 (`frontend/vite.config.ts`). Vite's default target
down-levels class fields, which Svelte 5 uses throughout, into helper code (~6 KB
across the bundle). The app already needs newer browsers than ES2022 does
(HelpTip's popover needs Chrome 114, Safari 17, Firefox 125).

Svelte's runtime is one chunk of its own (`svelteRuntimeChunk`, the page
build's `manualChunks` in `frontend/vite.config.ts`). Left to Rollup, the
runtime was cut into ~15 chunks by which pages use which piece (snippets,
`bind:this`, `<svelte:head>`, stores), several under 0.5 KB gzip, with its
largest part merged into an app chunk, and every component chunk imported
runtime names from several of them. As one chunk (21.5 KB gzip, importing
nothing) the total dropped 12 KB and every page's first load 3–6 KB, although
a page now also loads the few runtime pieces it doesn't use.
`src/lib/svelteRuntimeChunk.test.ts` keeps the rule in place.

Each dynamic import carries a preload list (Vite's `__vite__mapDeps`): the
chunks and CSS the loaded chunk needs, fetched in parallel with it. Vite lists
the loaded chunk's whole static import tree, most of which (the Svelte
runtime, the API client, shared UI) the importing chunk already imports
statically and so has loaded before its code runs. `preloadDedupe`
(`build.modulePreload.resolveDependencies` in `frontend/vite.config.ts`)
drops those entries; every CSS file and every chunk not yet loaded stays, so
nothing loads later or in a different order. −2.3 KB gzip across the bundle;
`src/lib/preloadDedupe.test.ts` pins the rule.

Svelte scopes each component's styles with a class on its elements. The
default is `svelte-<hash>`; `frontend/svelte-options.js` sets `cssHash` to
`s<hash>` (the same hash of the file name), which appears thousands of times
in the compiled templates and CSS: −2.6 KB gzip across the bundle and a little
off every first load. `src/lib/cssHash.test.ts` computes every component's
class the way the build does and fails if one equals a class the app writes
itself (`small`, `steps`…), or two components share one.

Output file names are short (`shortFileNames` in `frontend/vite.config.ts`):
7-character hashes instead of Rollup's 8 (the least it accepts below 4 096
chunks), and CSS files named by their hash alone, like SvelteKit's JS chunks
(`DaDhZLr.css`, not `LoadState.DaDhZLrP.css`). The names are repeated in
import statements, preload lists and the route manifest, where random
characters compress badly: −2.7 KB gzip. Everything under `_app/immutable/`
is still content-hashed, so the deploy's year-long caching is unchanged;
`src/lib/shortFileNames.test.ts` pins the patterns.

The calibration worker (`lib/calibration/autocal.worker.ts`) is part of the
page build, so the engine ships once (issue #9). Vite builds a
`new Worker(new URL(…))` as a bundle of its own, which carried its own copy of
the engine (62 KB gzip), most of which the pages load too. Instead,
`lib/calibration/runner.ts` takes the worker's URL from a virtual module,
`virtual:autocal-worker-url`, and `workerChunks` in
`frontend/vite.config.ts` emits the worker as one more entry of the client
build (`_app/immutable/workers/autocal.worker-<hash>.js`). Rollup then puts the
engine code the worker shares with pages in shared chunks, which the worker
imports as ES modules (it is a module worker, same-origin, so the CSP's
`worker-src 'self'` and `script-src 'self'` cover it). In dev the virtual
module returns Vite's own worker URL for the source file. The worker's file
holds only what no page runs (the run, the fit, the ensemble: 33 KB); starting
a fit from Settings fetches 45 KB of worker code where it used to fetch 62, and
the total bundle dropped 919 → 899 KB.

The preview worker (`lib/preview/engine.worker.ts`, roadmap WP-1.17: the
Yield panel's in-browser firm yield, issue #73, and the Preview of unsaved
edits against the last run, issue #284) is a second entry of the
page build in the same way (`virtual:preview-worker-url`, one `workerChunks`
plugin for both, `_app/immutable/workers/preview.worker-<hash>.js`). The
network run code both workers use then sits in a chunk of its own that only
the workers load, so the calibration worker's own file is 17 KB and the
preview worker's 4.3 KB (the yield search, and the read of two runs for the
unsaved-edits preview, which deliberately doesn't import `compareRuns`:
that module would put a second copy of every run comparison in a chunk of
its own). Its runner
(`lib/preview/runner.ts`) is a dynamic import of the panel, and only the
worker imports `lib/preview/compute.ts`, the module that calls the engine
(`compute.test.ts` scans for other importers). One request at a time, latest
wins: a newer one terminates the worker mid-search, since the engine loop is
synchronous. The bundle guard checks both workers import from `chunks/`.
The worker treats its message as untrusted data: `compute.ts` `parseMessage`
checks it strictly before the engine sees it (known keys only; the yield
parameters in the backend's `YieldParams` ranges; each input's outline; a
scenario's ops through `validateScenarioOps`), and answers a malformed
request with an error carrying its id.

That only pays because a chunk holds whole modules. A module a page and the
worker both use carries everything either of them calls, with its imports, so
the small things pages read must not live beside the run, fit or ensemble code.
They have modules of their own: `version.ts` (`ENGINE_VERSION`), `prepare.ts`
(`prepareRun`: settings, run window and aligned inputs, for the Data tab's
series preview and, with `runoff/stationAreaRain.ts`, its derived rain rows, both loaded only when used), `calibrate/params.ts` (`CALIBRATION_PARAMS`, bounds, starts),
`calibrate/objectives.ts` (objective ids and labels), `runoff/params.ts` (the
GR4J parameter table; the legacy one went with that model in engine 1.0.0), `runoff/pet.ts`
(`hasPotentialEvaporation`), `reference/wr2012Settings.ts` (the WR2012
settings, defaults and checks; `wr2012Resolve.ts` is the run's merge),
`uncertainty/options.ts` (ensemble options, labels and their diff),
`network/damCurve.ts` (the survey-curve check), and `waterYearOf` /
`waterYearLabel` in `calendar.ts`. Without the split, sharing grew the Runs tab
by 27 KB and compare by 32 KB; with it, compare's first load is 22 KB lighter
and a catchment on Runs 7 KB lighter. `frontend/src/lib/engineSplit.test.ts`
fails if one of those modules reaches the model code through a value import,
and the bundle guard fails if the worker stops importing from `chunks/`. The
cost: the Data tab loads the engine code it shares with the worker as several
small chunks, which compress worse (+2.7 KB, +4.3 KB with the series preview
open).

Rollup treats the engine as side-effect free (`treeshake.moduleSideEffects`
in `frontend/vite.config.ts`). Otherwise every engine module a page reaches
through the `@water-management/engine` barrel counts as a dependency of that
page even when the page calls nothing in it, and engine code lands in chunks
by those phantom edges (the farm and share pages carried ~13 KB of it). The
engine has no module that does anything when it loads, and
`frontend/src/lib/engineSideEffects.test.ts` keeps it that way: it fails on
any top-level statement in `packages/engine/src` other than a declaration.
The spreadsheet workers are Rollup builds of their own that don't read
`build.rollupOptions`, so the same rule is set again under `worker` (the
import worker kept scenario-op and fit-provenance code it never calls without
it); the same test checks both.

The `.xlsx` run export has a worker of its own
(`lib/spreadsheet/export/export.worker.ts`, 14 KB gzip), so the workbook
code never lands in a page chunk. Nothing on a page imports it. The Download
menu's "Workbook (.xlsx)" item dynamically imports a 0.5 KB runner
(`lib/spreadsheet/export/runner.ts`), which starts the worker with
`new Worker(new URL('./export.worker.ts', import.meta.url), { type: 'module' })`:
a same-origin script, so the CSP's `worker-src 'self'` allows it (no `blob:`
workers; `infra/scripts/check-csp.mjs` passes on the build). The worker does
the fetching (one bulk request per node, [api.md § Bulk run
series](./api.md#bulk-run-series)) and the building, posts progress per node,
and transfers the finished file back; Cancel terminates it. The parts are
written by `writer.ts`, the OOXML SheetJS CE 0.20.3 wrote for this workbook,
byte for byte, without SheetJS (issue #9: the worker was 88 KB gzip with its
mini build, 10.5 KB then). The run export only ever wrote text cells, numeric
cells with a number format, and column widths, so the parts are few and
fixed; `workbook.test.ts` builds each test workbook both ways (the SheetJS
path, kept as test-only `sheetjsReference.ts`) and compares the zips byte for
byte, and `writer.test.ts` fails if app code imports `xlsx` again. The same
worker builds a farm's audit workbook (issue #68) when the menu's request
carries `auditNodeId`: the engine's plan (`verify/audit.ts`) laid out by
`lib/spreadsheet/audit/`, the one workbook with formula cells, which SheetJS
never wrote, so the writer's formula cells and its `fullCalcOnLoad` flag are
pinned by `audit/auditWorkbook.test.ts` and `writer.formula.test.ts` rather
than by the byte comparison (a workbook without formulas is unchanged). That
code (the plan, the network modules it reads and the layout, 29 KB gzip) is a
chunk of its own, `workers/chunks/<hash>.js`: `export/job.ts` imports
`audit/download.ts` dynamically, only for an audit request, so a plain run
export never downloads it (until 2026-12-26 it was in the worker, 41 KB then). A
split worker needs `worker.format: 'es'` in `vite.config.ts`, since Vite's
default IIFE can't be split. A chunk that doesn't download comes back as the
message `chunk-failed`, the runner rejects with `ExportChunkFailed`, and the
Download menu shows the same reload message as for its own lazy import
(`ChunkFailed`). The zip
itself is written by `zip.ts` with the browser's
`CompressionStream('deflate-raw')`, since SheetJS's own browser deflate made
files ~2.5 times larger. The bundle guard gives spreadsheet workers
(`export.worker` and the workbook import's `import.worker`) their own
ceiling, apart from the calibration worker's, and what they load on demand
another (`largestSpreadsheetChunkKb`); it fails if the export worker stops
loading the audit code on demand. Neither carries a spreadsheet
library now, and the import worker is the larger.

The in-browser b023 workbook import (WP-1.31) is built the same way:
`lib/spreadsheet/import/import.worker.ts` (25 KB gzip) is the only code that
imports the parser and its workbook reader (`lib/spreadsheet/import/`; it
reads `.xlsm` and `.xlsx` alike). The import dialog dynamically imports a
~1 KB runner (`lib/spreadsheet/import/runner.ts`) when a workbook is picked,
which starts the worker the same way (`worker-src 'self'`) and posts it the
`File` itself, so the bytes are read in the worker, not copied from the page.
The protocol (`protocol.ts`, `messages.ts`): `parse` reads the workbook and
extracts the project, posting progress per sheet; `extract` builds the project
again with other options (the gauge as a reference) from the workbook the
worker still holds, in milliseconds; a failure comes back as a plain object
with the typed error's code and fields (the missing named ranges, sheet and
cell). `nodeCrops` reads a node-based workbook's [Crop_Factors] and
[Crop_Areas] instead (`nodeCrops.ts`, for the Load crop factors dialog):
only those two sheets are parsed, and it posts a crop set whose content
problems are warnings, not failures. Cancel, closing the dialog and a
finished import terminate the worker.
The reader is the import's own, not SheetJS: `zip.ts` inflates only the
parts the importer reads, with the browser's
`DecompressionStream('deflate-raw')` and hard caps ([security.md § Input
handling](./security.md#input-handling)), and streams each one through a
small XML tokenizer (`xml.ts`) into readers for the workbook and styles
(`workbookParts.ts`), the sheets (`sheet.ts`: each cell a few typed-array
slots) and the shared strings (`sharedStrings.ts`: only the ones those
sheets use). No sheet is ever held whole: on a large workbook the memory
the read adds over the file itself is about 90% lower than on SheetJS
(which built a string of each sheet's whole XML and an object per cell),
and it reads in half the time.
It reproduces the cells SheetJS gave the parser (its reference reader,
`sheetjsReference.ts`, is kept for the tests, which compare the two readers
cell by cell on the synthetic workbook, on hand-written edge cases and,
locally, on the client workbooks); where SheetJS read markup as text, the
reader departs from it, as its modules' headers say.

The trade-off: split chunks compress a little worse than one big chunk, so the
total shipped JS+CSS grows by a few percent, in exchange for a cold open of a
catchment downloading about 85 KB (gzip) instead of about 300 KB. The bundle
guard (`pnpm check:bundle`, `scripts/guards/check_web_bundle_budget.mjs`)
holds the largest single chunk down, which is what catches a tab's code
sliding back into the page chunk. Tab chunks have a higher ceiling of their
own (60 KB against 42 for pages, routes and shared chunks): a tab loads on
top of the page, only when opened, so the panels it always renders stay in
its chunk rather than paying split overhead as chunks of their own. The
guard finds the tabs from the page's `LOAD` map and the chunk map
`vite.config.ts`'s `chunkModuleMap` writes beside Vite's manifest
(`.svelte-kit/output/client/.vite/chunk-modules.json`, never shipped),
since chunk file names are bare hashes.

The client build minifies with Oxc (`build.minify: 'oxc'`, Vite 8's
default). Under Vite 5 it used Terser rather than esbuild, because Terser's
mangler reuses the same short names in every scope and gzip compresses that
~5% better (−50 KB on 2026-09-27, the guard's change log); on Vite 8 Oxc does
the same and measured 5 KB smaller than Terser (2026-09-28), so Terser is
gone. The page build and the spreadsheet workers are Rolldown builds
(`build.rolldownOptions`, `worker.rolldownOptions`); the Svelte runtime chunk
is a `codeSplitting` group, Rolldown's replacement for `manualChunks`.

## First load (frontend)

A full page load resolves the session first: the root layout asks
`GET /auth/me` and renders the route only once it has answered (a 401 sends
the visitor to `/login?next=…`, `lib/auth/session.svelte.ts`). On the
catchment page (`/projects/<id>`) the layout starts that page's own requests
(the project, its model, and its series and runs lists) in the same breath
instead of after it (`lib/workspace/firstLoad.ts`), saving one API round trip
on every load; the page takes them over when it mounts. The auth gate is
unchanged: nothing reads them until `/auth/me` has answered for a signed-in
user, and when it fails the layout drops them (a signed-out visitor's just
answer 401 into a promise nobody reads). A client navigation to a catchment
fetches as before, since the session is already known. Then Model quality
(on the Calibration page since issue #586 Round 3, Runs & results before)
renders its panels after the flow-duration curve only once the hydrograph is
painted ([ui.md § Calibration](./ui.md#calibration)). Measured 2026-09-27 on a production
build, median of 9 loads of an 8-year run, time to the hydrograph's first
paint: 323 → 268 ms, and 997–1167 → 643–755 ms at 4× CPU throttling.
`auth.spec.ts` pins the request order and `runs-page.spec.ts` the paint order.

## Stale responses (frontend)

A page that asks again while its last request is still out (another
project, a refresh, Try again, a pasted link) must never let the earlier
answer land over the later one. `lib/api/latest.ts` is the one sequencer,
latest wins, in two forms: `latestCall(load)` wraps a loader, so an earlier
call that comes back later answers `{ current: false }`, its failure too
(the latest call's failure is thrown); `latestOnly()` hands out checks for a
step of several awaits written in place. Each call site keeps its wrapped
loader in a `.ts` module beside it, where a unit test answers two requests
out of order:

- the project list (`components/projects/listLoad.ts`: the list page, read
  again on Try again and after an import, and the Compare page's picker);
- the catchment page (`workspace/pageLoads.ts`): moving to another project
  while one loads never draws the first project's answer, or its error, and
  the series list, which several writers set (the page's load, a header
  upload's refresh, the Time series tab's own reads, which the page hands it
  as `listSeries`, and the tab's changes), is ordered by when each list was
  asked for, so an older one never replaces a newer one already shown, while
  a newer read that fails doesn't hide an older answer still to come;
- the Time series tab (`components/series/seriesLoads.ts`): each round of reading every series' values (a later round, after a day is
  edited, wins; the values cache checks entries against each series' last
  change, so a late answer may still be cached);
- the Map's data step (`components/map/startDataLoad.ts`), read again after
  each change on the tab;
- the report page (`components/report/reportLoad.ts`): changing `?run=`
  while the previous run's report still loads never shows that run under
  the new address (issue #859);
- the Overview's recent notes (`components/notes/recentLoad.ts`), read
  again whenever a note changes in any drawer and on Try again;
- the Restriction log (`components/restrictions/logLoad.ts`): its first
  page and its older pages share one sequencer, so neither an older page
  nor another project's first page lands over the newer first page;
- the share page's link (`routes/share`) and the evidence pack and verify
  pages' lookups;
- the farm view: its alert card (`FarmAlerts`, through `latestCall`), so a
  late answer or failure for the catchment left behind never shows or clears
  this one's alert; the river card's "who can see" list
  (`components/farm/accessList.svelte.ts`), keyed by the farm because the card
  isn't remounted on a move to another unit; and the "Your hydrological
  units" list, whose every step checks it is still the latest load.

A picked file's read has its own guard (`files/latest.ts`), and the
preview and calibration workers stop a superseded request themselves. The
run-result charts (`components/runs/cache.ts` callers such as `RunChart`)
check that the run or series they asked for is still the one shown.

## The landing page: the prerendered routes

The app is a static SPA (`ssr = false`, `prerender = false` in
`routes/+layout.ts`): every route renders in the browser from the fallback
`index.html`. The public landing page (issue #57) is the exception.
`routes/welcome/[[lang=locale]]/+page.ts` sets `ssr = true` and `prerender = true` (as do the
legal pages, `routes/privacy` and `routes/terms`, the methods page,
`routes/methods`, and the data sources' credits, `routes/data-sources`: `STATIC_PATHS` in
`lib/auth/session.svelte.ts`), so the
build writes `welcome.html` with the page's HTML and its meta and Open Graph
tags in it: crawlers and link previews read it without running the app, and a
visitor sees it before any script. The landing page is written once per
language (issue #137): the optional `[[lang=locale]]` parameter (matched by
`src/params/locale.ts`: a language of the table other than English) and the
route's `entries` add `welcome/af.html`. The route's load returns the
language and its catalogue, and the page applies them as it renders, so the
prerender and the hydration are in the address's language; `hooks.server.ts`
(it runs only at build time here) rewrites `<html lang="en">` for that route
alone, since the i18n state is module-wide and the fallback `index.html`
must not inherit the last page's language. CloudFront's `spa_rewrite` function serves
`/welcome` from `welcome.html`, `/welcome/af` from `welcome/af.html` (its
`PRERENDERED` list), the pricing page (issue #641, `routes/welcome/pricing/[[lang=locale]]`, built the same way and treated as a landing route by
`hooks.server.ts` and the root layout: `LANDING_ROUTES`) from `welcome/pricing.html` and `welcome/pricing/af.html`, and `/privacy`, `/terms`, `/methods` and `/data-sources` from theirs (`infra/s3_cloudfront.tf`, guarded in
`guardrails_baseline.tftest.hcl`, and `infra/scripts/cloudfront-functions.test.mjs`
checks `PRERENDERED` against the routes and the language table, so a new
language can't 404 in production only; the e2e static server mirrors it). The absolute URLs in
its tags come from `paths.origin` (SvelteKit's config in `frontend/vite.config.ts`): the build's `SITE_ORIGIN` (the
deploy passes `PUBLIC_SITE_URL`), else `http://localhost:7777`. These pages,
and the fallback `index.html`, carry their CSS in a `<style>` block instead of
linked stylesheets (`inlineStyleThreshold`, issue #92), since each link blocked
the first paint; client navigation still loads the cached CSS files. The
landing page never asks for the session (`GET /auth/me`): the root layout asks
once the visitor goes on to another page ([ui.md § Landing page](./ui.md#landing-page)).

A signed-out `/` shows the same component client-side: the root layout renders
`lib/components/landing/Landing.svelte` in place of the projects page, a lazy
chunk fetched beside `/auth/me`. Serving `welcome.html` at `/` instead was
rejected: `/` is also the signed-in project list, and a prerendered landing
there would flash for every signed-in user and fail hydration. The landing
imports no workspace code, no uPlot and no engine: its figures are a small
generated module (`data.generated.ts`), made by running the engine at build
time (`pnpm gen:landing-art`), and it reads shared constants from leaf modules
(`network/supplyThresholds.ts`), never through a module that brings engine
chunks with it; `pnpm check:bundle` caps what its first visit preloads
(`landingFirstLoadKb`).

## Shared CSS (frontend)

Styles live in two places. `frontend/src/app.css` is global and loads with
every page: the design tokens (light and dark), element defaults, and the
shared classes (`.btn`, `.field`, `.panel`, `table.data`, `.alert`,
`.badge`, `.stat`, `.muted`, `.num`, …). Everything else is a component's
own scoped `<style>`, which Svelte compiles with the component's hash class
and ships in that component's chunk.

The shared utilities at the end of `app.css` (issue #9) were scoped copies
until then: `.small` (secondary text, 0.8rem; 53 copies), `.u` (a unit in a
label or table head; 22) and `.seg`, the segmented control (a row of `.btn`
joined into one, any number of buttons; 5). Use them rather than copying
the rule into a component. A component that needs a different value keeps
its own rule, which wins because its selector carries the hash class (a
few have `.small { font-size: 0.85rem }`, and the Settings sections a `.u`
with its own size). They come after the other shared rules so they win the same
ties the scoped copies did. `e2e/tests/shared-css.spec.ts` pins their
computed styles (light, dark, phone, desktop, the report in print, the
override editor's three-button switch).

Small text has two size tokens in `app.css`, `--font-xs` (0.75rem) and
`--font-sm` (0.8rem), which a phone (under 640 px, on screen) lifts to
12 px. Shared classes and components set small text through them, never a
literal size under 0.85rem (`frontend/src/lib/uiPatterns.test.ts`; print
styles and the listed svg, glyph and count-bubble exceptions aside), so the
phone's floor holds app-wide (issue #521, ui-playbook § 3 "Type scale").

A rule moves into `app.css` only when it is identical in three or more
components *and* the move lowers the total: global CSS is on every page's
first load, so a rule only a lazy tab uses costs every other page for
nothing. Moving these three saved 1.0 KB gzip in total and 0.1–0.2 KB on
the Runs, Network, Data and Settings tabs and the report, for ~0.06 KB more
on pages that use none of them (home, sign-in, /farm, /share). Measured and left scoped:
the loading spinner (−0.3 KB total but +0.1 KB on /farm, /share and sign-in,
which never show it), `.stat dd.sub` (−0.07 KB, and three components style
their `dd.sub` differently, so a global rule would leak into them), and the
Settings sections' repeated field and table rules (their copies share one
lazy chunk, where gzip already folds them).

## Request lifecycle (backend)

1. CloudFront adds `X-CloudFront-Shared-Secret`, and the backend rejects
   requests without it (`403`; the check is off locally when the secret is
   empty).
2. App-wide middleware: CORS (only `ALLOWED_ORIGINS`, with credentials),
   Hono's CSRF check (cross-origin form posts get `403`) and a 4 MB body
   limit (`413`; `POST /projects/import` has its own 5 MB cap instead).
3. On every route except the public ones (`/health`, and the sign-in and
   emailed-link `/auth/*` routes), `requireUser` verifies the `wm_session`
   JWT (HS256, jose), checks it was issued after the user's
   `sessions_revoked_at` watermark (one `app_user` lookup by primary key, a
   single autocommit statement, `queryWithoutUser` in `db/tx.ts`: wrapping it
   in a transaction made it three round trips on every request), and sets
   `userId`. Otherwise `401`. The ingest routes (`/ingest/v1/*`, WP-2.9)
   take a per-project API key instead (`requireApiKey`, `ingest/auth.ts`):
   the key is checked in constant time and rate-limited per key, and the work
   runs in `withApiKey`, which sets `app.current_api_key_id` and no user
   ([security.md § API keys](./security.md#api-keys)). The billing
   provider's webhook (`POST /billing/webhook/:provider`, issue #641) has no
   session either: its credential is a signature over the raw body, and it
   applies the event through `app_billing_apply` in `withoutUser`
   ([billing.md § Webhooks and providers](./billing.md#webhooks-and-providers)).
4. Project routes open **one transaction** on a pooled `pg` connection as
   `water_app` and run `set_config('app.current_user_id', userId, true)`. Every
   query inside it is filtered by RLS ([data-model.md § Access control](./data-model.md#access-control)).
   A route that runs the engine opens two, one to read and one to store, and
   runs the engine between them with no connection held
   ([§ A model run](#a-model-run)).
5. zod validates the input. The model document is saved in one transaction
   (rows missing from a `PUT` are deleted). Tree validation runs before the
   write. `saveModel` (`model/store.ts`) is set-based: one statement clears the
   way (deletes and temporary names), then one upsert per table takes the
   whole row list as a jsonb parameter (`jsonb_populate_recordset` against the
   table's row type), so a save is at most nine statements whatever the
   model's size. `loadModel` builds the document in one statement
   (`json_agg` per table), and the history snapshots load settings and model
   together. A whole `PUT` is ~18 round trips, down from ~42 for a 3-node model
   and growing with it, because each round trip waits its turn when the API
   is busy (issue #41); `model/store.db.test.ts` pins the fixed statement count.
6. Errors map to `{ error, details? }` with 400/401/403/404/409/413/429,
   and anything unexpected to a generic 500; raw database error text never
   reaches the client ([api.md § Errors](./api.md#errors)).
7. The response is **streamed** in both runtimes (WP-1.29a, issue #283):
   the Node server writes a `ReadableStream` body as it is read, and in
   Lambda the Function URL is in `RESPONSE_STREAM` mode with the app behind
   `backend/src/http/lambdaStream.ts` (status, headers and `Set-Cookie` in
   the stream's prelude). Most routes answer one JSON chunk; the CSV
   downloads (`export/download.ts`) measure the file inside the transaction
   (`413` past 50 MB), then write it from memory after the transaction has
   ended, so no database connection waits on a slow client. A body that
   fails partway cuts the response off instead of ending it
   ([deployment.md § Response streaming](./deployment.md#response-streaming)).

## Data flow of a model run

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as API (Lambda)
  participant P as Postgres
  B->>A: POST /projects/:id/runs
  A->>P: BEGIN REPEATABLE READ READ ONLY; set app.current_user_id
  A->>P: role check (editor); SELECT project, nodes, crops, areas, transfers, series (RLS)
  A->>P: COMMIT (connection back to the pool)
  A->>A: runModelChecked(input), no transaction open
  A->>P: BEGIN; set app.current_user_id
  A->>P: role check (editor) again
  A->>P: INSERT model_run (inputs snapshot, summary)
  A->>P: lock the project's runs; app_store_series_blob (new values only; the DB keys them), INSERT run_input_series
  A->>P: INSERT run_series × N (double precision[]; after the inputs, which a DWS mark is checked against, 235)
  A->>P: DELETE runs beyond the newest 20 (pinned, nominated and cited runs exempt; unused blobs collected)
  A->>P: COMMIT
  A-->>B: 201 { run, removedRunIds }
  B->>A: GET /runs/:runId/series?key=…&nodeId=…
  A-->>B: { startDate, values }  (one series per chart)
```

On the Runs tab the catchment flows the first charts draw (natural,
simulated, observed, EWR) are requested the moment the run's detail
arrives (`prefetchSeries`, `runs/cache.ts`), not when the charts mount:
rendering the results page takes half a second or more on a loaded machine,
and the panels further down would otherwise ask first.

### A model run

A request that runs the engine holds **no database connection while it
computes** (`runOutsideTransaction`, `backend/src/runs/execute.ts`). A long
run used to run inside the request's transaction and so pinned a pooled
connection, and with it any locks and snapshot, for the whole run (issue
#41). Now it has three steps:

1. **Read**, in a `READ ONLY` transaction at `REPEATABLE READ`
   (`withUser(…, { readOnly: true })`): the role check and the inputs. That
   is one consistent snapshot, so the settings, model and series agree with
   each other however many queries the read takes.
2. **Compute**, with no transaction open. The engine is synchronous, so a
   run still occupies the Node thread. Only the database is freed.
3. **Store**, in a new transaction: the role check again, then the run,
   its outputs and stored inputs, the trim and the read-back. The outputs go
   as binary arrays, constant ones built in the server, and the stamp is
   signed from the bytes sent (data-model.md § Time-series storage, 304): a
   client-sized run (400-odd series of some 16 000 days each) stores in
   ~0.5 s.

Between steps 1 and 3 the world may move:

- **The caller loses access.** Step 3 checks the role again, so a user
  removed from the project, or made a viewer, while the engine ran gets
  404/403 and nothing is stored. RLS would refuse the insert anyway; the
  check makes the answer clean.
- **The project changes.** The run stores the input read in step 1 (its
  snapshot and stored series), so its results always match its stored
  inputs and "Check reproduction" finds it identical. It is a run of the
  project as it stood when read, exactly as a run followed a moment later by
  an edit would be. The run's "What changed since this run" shows the
  edit. It is not redone, because a steady stream of feed writes could make
  a redo go on for ever, and new data queues its own re-run. One transaction
  had the same gap: nothing locked the inputs, and under READ COMMITTED each
  read could see a different moment.
- **A scenario changes** (`runScenario`, `scenarios/execute.ts`). Step 3
  takes the project's run lock (the delete and rebase routes take it too),
  reads the scenario again and refuses with `409` if its ops, base run, owned
  nodes or origin moved, or `404` if it was deleted. A new name or
  description doesn't change the result, so the run is stored under the
  scenario as it was computed.

The same split is used by `POST /projects/:id/runs`, a scenario run, an
import's run, `GET …/runs/:runId/reproduce` (read, then re-run; nothing to
store) and storing an uncertainty ensemble (`POST
…/uncertainty/:uid/result`, whose server check re-runs members; step 3 only
stores while the ensemble is still `started`, so of two posts only one
stores). `connection.db.test.ts` pins it with a pool of **one** connection
and an injected engine: another query succeeds while a run computes.

### Connections per request

A Lambda container serves one request at a time, so the API's pool is small:
`DB_POOL_MAX=2` (`infra/lambda.tf`, read by `db/pool.ts` `poolMax`, which
refuses anything but a whole number of at least 1; the production config
check requires it on the API and the worker). Production's database
connections are sized on the API's reserved concurrency × that pool (25 × 2
= 50; [infra/README.md § Connections](../infra/README.md#database-rds-postgresql-17-not-aurora-serverless-v2)). That
holds because **a request holds at most one connection at a time**: the
routes run their transactions one after another (a model run's read, then
the engine with none, then the store), no transaction callback opens
another (`withUser`, `withoutUser`, `queryWithoutUser`), the auth middleware
releases its session check before the handler runs, and a `Promise.all`
inside a transaction (the split shape's `loadFeature`s) queues on its one
client. Nothing may outlive the response either: Lambda freezes the
container with it, still holding a connection, into the next request. The
channels route awaits finishing its elevation-model attempt before it
answers for that reason (`delineation/channelRoutes.ts`). The second
connection is headroom, not a budget: a route that nested a transaction, or
ran two in parallel, would need it, and a third would wait. In Lambda that
wait fails after 10 s (`db/pool.ts` `acquireTimeoutMs`, an error the
`lambda-errors` alarm counts) rather than holding the container until its
30 s timeout; off Lambda the pool waits, since many requests share it.

The worker does nest: a job's transaction stays open while its progress
(`jobs/runner.ts` `reportProgress`, a `withoutUser`) or a render handler's
`withUser` runs, so a job holds two at once, which its pool of 2 allows.

**Jobs keep the engine inside their transaction.** The `rerun`, `yield`,
`sweep` and `outlook` handlers run in the job's `withUser` transaction (`executeRun`, one
transaction). A job's writes must commit together with its `done` (see
[Background work](#background-work)), which is what makes a retry after a
crash or a lost lease store nothing twice. The worker's pool serves one job
at a time and no request, so the connection a job holds is one nobody else
is waiting for. Splitting a job would need a two-phase handler API with its
own idempotency; do that only if jobs start competing for connections.

## Background work

Work that shouldn't run inside a request, or can't fit the API Lambda's 30 s,
goes through one job queue (roadmap WP-2.8; `backend/src/jobs/`,
`016_jobs.sql`). Its consumers are `rerun` (a model run off the request
path: the automatic re-run after new data,
[§ Automatic runs](#automatic-runs)), the data feeds' `feed_fetch` /
`feed_ingest` ([§ Data feeds](#data-feeds)) and the server-side PDF's
`report_render` ([§ Server-side reports](#server-side-reports)) and the
dam yield's `yield`, the scenario sweep's `sweep`, the seasonal
outlook's `outlook`, automated calibration's `auto_calibration` and
`uncertainty` (below), and the Map's `delineate`, a catchment too large for
the delineation request (`jobs/handlers/delineate.ts`,
[design/delineation.md § Where it runs](./design/delineation.md#where-it-runs)), and the
evidence pack's § 8 `future_yield` (`jobs/handlers/future-yield.ts`, reading
the data copy's NEX-GDDP-CMIP6 aggregates, [evidence-pack.md § Future
yield](./evidence-pack.md#future-yield)), and the Scenarios tab's
`climate_factors` (`jobs/handlers/climate-factors.ts`, the same reading of
the copy, stored as the catchment's change factor table, [scenarios.md §
Future climate](./scenarios.md#future-climate-issue-621-slice-5-282_climate_factors)), and an
issued licence's `scenario_run` (`jobs/handlers/scenario-run.ts`, 293: the
run of its licensed terms that the evidence report's § 4 reads, queued by
`…/decide` and `…/appeals` when the terms in force differ from the ops
applied for, [scenarios.md § Applications](./scenarios.md#applications-wp-33)), and a
cumulative assessment's `assessment_yield` (`jobs/handlers/assessment-yield.ts`,
297: one dam's firm yield on one of its runs, fanned out by the `assessment`
job and gathered by the last one back; a dead one fails the assessment
through its handler's `onDead`, which the runner calls as the acting user
once a job is dead, or, for a death no hook sees, the tick's sweep after its
jobs (301 `app_fail_stopped_assessments`), [scenarios.md § Cumulative
impact](./scenarios.md#cumulative-impact-wp-311)); step 2's
alerts plug in as a further kind.

- **The `job` table is the source of truth in every environment**: status,
  `run_after` (delay and backoff), the dedupe key, attempts and a sanitised
  last error. A transport only wakes a worker ("look at the table now"), so a
  lost wake-up delays a job by one poll or tick and never loses it.
- **Transports** (`JOB_TRANSPORT`, `jobs/wake.ts` `wakeWorker`):
  - `inprocess`, the default: the local worker process
    (`pnpm dev:run:worker`, or `pnpm dev:full` with the app) ticks every
    `JOB_POLL_SECONDS` (15) and at once on `LISTEN job_queued`, which the
    table's insert trigger NOTIFYs at commit. Postgres only; no AWS, no
    LocalStack. `pnpm dev:jobs:tick` runs one tick and exits. The loop
    itself is `jobs/loop.ts` (`startWorkerLoop`, tested with fake timers in
    `loop.test.ts`): one tick at a time, and any number of wake-ups during a
    tick run exactly one more after it; a tick that throws is logged and the
    loop goes on; a listener that can't connect or drops is reconnected
    after 5 s, doubling to at most 60 s while it keeps failing, and the poll
    runs throughout. The delay goes back to 5 s only after a listener has
    stayed connected for 60 s, so one that connects and drops at once backs
    off too; a connect that fails while the worker stops schedules no retry.
  - `memory`, for tests: the enqueueing request runs the tick inline.
  - `sqs`, production: the API sends a wake message to the `jobs` queue,
    which triggers the worker Lambda; an EventBridge schedule also ticks it
    every 5 minutes (infra/jobs.tf).
  The queue messages and the SQS sender live apart in `jobs/transport.ts`,
  which the fetcher and renderer Lambdas import: `wake.ts`'s `memory`
  transport reaches the runner, and so `pg`, every handler and the engine,
  which Lambdas without a database must not carry (`lambda-fetcher.test.ts`
  checks the fetcher's import graph; `package-lambdas.sh` refuses either
  bundle if esbuild's metafile lists a `pg` input). The feed sources and
  `series/limits.ts` take their date helpers from
  `@water-management/engine/calendar`, never the package root, so the only
  engine modules in the fetcher bundle are `calendar.ts`, the CHIRPS
  provenance constants (`/provenance`) and the DWS table reader (`/dws`,
  which imports only `calendar.ts`); the same test asserts it.
- **A tick** (`jobs/runner.ts`) deletes jobs finished more than 30 days ago,
  then claims due jobs one at a time through `app_claim_jobs` (`FOR UPDATE
  SKIP LOCKED`, a lease) and runs each. Before each claim, in its
  transaction, `app_reap_expired_jobs` (421) kills the running jobs whose
  lease ran out with no attempts left (their worker died or timed out each
  time) or a cancel pending, and the tick logs each death by its reason, so
  such a dead letter logs `job_dead` (the alarm) and queues its project's
  job_dead check like any other. With `waitDueMs` (the worker
  Lambda: `WORKER_WAIT_DUE_SECONDS`, 30, `JOB_WAIT_DUE_SECONDS` overrides;
  the local loop: its poll interval), a tick with nothing due asks
  `app_next_job_due` (305) how soon the next queued job comes due and, when
  that is within `waitDueMs` and the time budget, waits for it and goes on
  claiming. Nothing else would run such a job soon: the worker never sends
  itself a wake message (only the API does, infra/jobs.tf), so a job one job
  queues a few seconds on (a data feed backfill's next window from the
  cell cache, `CACHED_NEXT_SECONDS`) otherwise waited for the 5-minute tick, and a
  CHIRPS backfill read from our copy moved one window a tick
  (2026-11-02). The worker Lambda's tick is bounded by its time budget (the
  Lambda's remaining time less a minute), not a job count
  (`WORKER_MAX_JOBS`, 1000; `JOB_MAX_PER_TICK` overrides): at `runTick`'s
  default of 25, 13 feeds backfilling ran 25 windows and stopped. Jobs are
  claimed oldest `run_after` first, so one chain can't starve other work: a
  job queued now runs before any link queued after it. A job's `run_after`
  counts from the moment it is queued (`enqueueJob`, `clock_timestamp()`),
  not its transaction's start: a link queued due at once at the end of a
  long job (a CHIRPS window read from our copy, `COPY_NEXT_SECONDS`, 0)
  would otherwise date from before jobs queued while that job ran, and jump
  ahead of them (jobs.db.test.ts). A tick with waiting
  off (the default: tests, `pnpm dev:jobs:tick`, the e2e tick) stops at the
  first moment nothing is due, so it never runs a chain whose links are
  queued seconds on; a chain due at once (the copy's backfill windows) it
  runs up to its job cap (`JOB_MAX_PER_TICK`; the e2e tick's `maxJobs`). `runTick({ projectIds })` claims
  only those projects' jobs: the e2e suite's tick (`worker.ts --once
  --project <id>`), so parallel tests never run each other's jobs; its feed
  schedule queues only those projects' due feeds too, so a test's tick never
  queues another test's new feed, which is due at once (it had left
  station-api-feed.spec.ts's card showing a fetch nothing would run, issue
  #784). The worker Lambda and the local loop never pass it.
- **Each job runs as its acting user**, the member who queued it (an editor,
  or for `report_render` any viewer: `023_reports.sql` widens the job insert
  policy for that one kind): the worker
  opens `withUser(acting_user_id)`, checks the user still holds the handler's
  role (and fails the job closed, dead with no retry, if not), reads and
  validates the payload under RLS, runs the handler, and records `done` via
  `app_finish_job` **in the same transaction**, so the work and its "done"
  commit together. There is no principal that bypasses RLS: only claim,
  finish, purge and the queue stats cross projects, as `SECURITY DEFINER`
  functions that never return a payload. After the jobs and the alert
  mails, each tick sends the evidence pack notices the issue and withdraw
  routes queued (`evidence/notices.ts`, as each recipient;
  [evidence-pack.md § Notices](./evidence-pack.md#notices)). Then it sweeps any erratum
  it hasn't swept with its current range (`app_erratum_sweep`, queuing one email per erratum,
  project and owner whose project holds a run it may affect) and sends the queued known-bug
  emails (`errata/notices.ts`, 153; [legal/known-defect-procedure.md](./legal/known-defect-procedure.md)).
  Last, it completes the resets of a lost second factor whose 3-day wait is
  over and sends the waiting ones' daily reminders (`auth/mfaReset.ts`
  `runMfaResets`, 205; a step of the tick, not a job kind, since a job
  belongs to a project and a reset to an account;
  [security.md § Two-step sign-in](./security.md#two-step-sign-in) → Recovery).
  Then it queues and sends the annual renewal notices: one email per
  subscription and period to a person on a yearly plan, 60 business days
  before it ends (`billing/renewal.ts` `runRenewalNotices`, 329; a tick step
  too, since a subscription belongs to an account, not a project;
  [billing.md § Renewal notice](./billing.md#renewal-notice)).
  Each tick also purges finished jobs
  after 30 days, settled pack notices and erratum notices after 30, report rows after 8, and invites 90 days past their expiry
  (`app_purge_invites`, 048), and ended second-factor resets after 90 days (`app_mfa_reset_purge`, 205).
  Each purge (jobs, invites, deleted notes, the erasure log, the assistant's
  usage, billing events, pack and erratum notices, report rows, deleted
  reports' PDFs, alerts, alert answers) runs in its own transaction through
  `purgeStep`, as the billing sweeps run through `billingStep`: one that
  throws (a broken function, a lock timeout) is logged as
  `tick_purge_step_failed` with its step and SQLSTATE only, listed in the
  tick result's `purgeFailed`, and tried next tick, while the rest of the
  tick (billing sweeps, feeds, report schedule, alerts, jobs, emails) still
  runs. Before, one purge failing every time stopped every tick. The worker
  reports the count as `PurgeStepsFailed`, which the `purge-tick-failed`
  alarm reads. The tick's other global steps (the feed, report and alert
  schedules, the stopped assessment and pack re-run sweeps, and the alert,
  notice, licence record, second-factor reset, renewal and plan email
  sends) run the same way through `tickStep`: `tick_step_failed`,
  `stepsFailed`, `TickStepsFailed`, the `tick-step-failed` alarm. Only the
  claim loop and the closing queue stats still fail the tick ([deployment.md
  § Background jobs](./deployment.md#background-jobs)).
- **Failure**: the transaction rolls back, and the failure is recorded in a new
  one. Retries back off `2^attempts` minutes; after `max_attempts` (default
  5), or on a failure no retry can fix (bad input, a lost role, no handler),
  the job is `dead` and logs `job_dead`, which alarms in production, and
  queues a job_dead alert check for the project (emailing its owners when the
  project has that alert on, [§ Alert emails](#alert-emails)). The stored error is written by us
  (`jobs/errors.ts`), never database text, and never another library's or
  the runtime's words: a handler's catch-all (`unexpectedFailure`: the
  assessment, firm yield, sweep, outlook, ensemble and automated
  calibration jobs) stores fixed words ("the sweep failed") and logs the
  detail as its name, code and stack frames. The engine's own words, which
  name what to fix in the input, are kept where a handler catches only the
  engine (the run, scenario run, yield and future yield jobs).
- **A worker that dies** mid-job leaves it `running` until its lease
  (`JOB_LEASE_SECONDS`, 360) runs out; the next tick claims it again. The
  lease token fences the old worker: if it wakes up and tries to finish, it
  gets nothing and rolls its work back.
- **Progress and cancel** (040_yield): a handler may call
  `progress(pct)`, which writes `job.progress` through `app_job_progress` on
  its own connection, outside the job's transaction (whose writes nobody sees
  until it commits), so `GET /jobs` shows it at once. Only the lease holder
  of a running job can write it. It answers false once someone cancelled the
  job (`app_cancel_job_outcome`, 285, which kills a waiting job outright and
  flags a running one, and says whether this call changed it) or the lease
  was lost, and the handler then stops: dead, `cancelled`, its work rolled
  back. A cancel is not a dead letter: logged as `job_cancelled`, not
  `job_dead`, so no alarm, and the job_dead alert counts neither a
  cancelled job nor a superseded one (below; `alerts/evaluate.ts`). Which of
  the three a death is lives in `job.dead_reason` (`cancelled`, `superseded`,
  `failed`; 394, issue #904), set by the SQL that kills the job, and the
  runner's logs and the alert read it, not the error text. A cancelled running
  job that hands itself back (`JobRelease`), fails in a way worth retrying,
  or loses its worker is dead as cancelled too, never queued again to redo
  work until its next progress report. `future_yield` and `climate_factors` report after each model read
  from the copy, and `future_yield` after each case it runs
  (`runFutureYieldAsync`), so a cancel lands before the next.
- **`yield`** (WP-3.6, `jobs/handlers/yield.ts`, [api.md § Yield](./api.md#yield)):
  the engine's firm-yield search (`network/yield.ts`, model.md §2.13) on a
  saved run's stored inputs or a scenario applied to its base run, as the
  editor who queued it. Natural flow and the network plan are built once;
  a curve is one search per capacity, with `progress` between them (a
  cancel lands there). It writes one `yield_result` row and keeps the newest
  5 per run or scenario and dam. The engine is synchronous, so the job holds
  its transaction for the whole search (seconds for a firm yield, under a
  minute for a curve, [model.md §2.13](./model.md#213-firm-yield-and-storageyield-engine--0340-roadmap-wp-36)),
  well inside the 360 s lease. At most 2 pending per user.
- **`sweep`** (issue #53 R2, `jobs/handlers/sweep.ts`, [api.md § Sweeps](./api.md#sweeps),
  [scenarios.md § Sweeps](./scenarios.md#sweeps)): a base run × up to 12
  named op sets, as the editor who asked. The base run's stored input is
  rebuilt once; each member's ops are applied (`checkScenario`) and the
  engine runs, and the member stores its run summary, or its problems when
  its ops don't apply (the sweep carries on). `progress` after each member;
  no cancel (at most 12 runs, each well under a second on an example
  catchment). The sweep row and its members are written by the request in
  the same transaction as the job, and completed by the job. At most 2
  pending per user.
- **`assessment`** (roadmap WP-3.11, `jobs/handlers/assessment.ts`,
  [api.md § Assessments](./api.md#assessments),
  [scenarios.md § Cumulative impact](./scenarios.md#cumulative-impact-wp-311)):
  the baseline, each of up to 8 scenarios alone and all of them together,
  as the editor who asked, all on the current engine so every column is one
  engine's. The members' ops were copied from their scenarios when the
  assessment was written; the job checks again that they combine
  (`combineScenarios`) and stores each member's summary and the cumulative
  report (`cumulativeImpact`), or why it was refused. `progress` after each
  run; no cancel. At most 2 pending per user.
- **`auto_calibration`** (issue #153, `jobs/handlers/auto-calibration.ts`,
  [api.md § Automated calibration](./api.md#automated-calibration),
  [model.md §2.10j](./model.md)): the next piece of a run of the
  calibration rules, as the editor it runs as. A case's fit (each start and
  validation fit a separate DDS search) runs over as many jobs as it needs:
  a job runs the searches in order until one more model run would pass its
  4 minutes (or the worker's deadline), pauses the one under way, stores its
  state and the finished searches' outcomes in the row's `work` (290) and
  queues the next piece; the job that has every search builds the case and
  appends it. A paused search resumes exactly, so the case is an unbroken
  fit's. One job at a time per run, 2 attempts each; a job claimed with under
  30 s left in the tick is handed back (`JobRelease`); a fit taking far more
  jobs than estimated fails the run. The request refuses rules whose last
  step of a fit can't fit one job, or whose whole run is estimated past 6
  hours, from the model's size rather than a clock (`calibration/estimate.ts`). The
  last case picks the kept fit. Queued by new data (`start: 'new_data'`,
  `app_enqueue_auto_calibration`), the first job plans the run instead, and
  the last applies the kept fit when the rules say so and are signed off. At
  most 1 pending per user.
- **`uncertainty`** (issue #153, `jobs/handlers/uncertainty.ts`): the
  server's own run of an uncertainty ensemble started on the run an applied
  automated fit made; it computes every member and stores the row once
  (nothing to verify: the server ran it). Refused when a run × the members
  is estimated, from the model's size, to take more than 4 minutes, and
  stopped if it runs past them; the browser path (Runs tab) still works.
- **`outlook`** (issue #53 R5, `jobs/handlers/outlook.ts`, [api.md § Seasonal outlooks](./api.md#seasonal-outlooks),
  [model.md §2.15](./model.md#215-seasonal-outlook-an-esp-ensemble-from-a-decision-date-issue-53-r5-engine-core)):
  a base run × a season × up to 6 demand levels over the record's analogue
  years (at most the newest 40), as the editor who asked. The base run's
  stored input is rebuilt and run once (its state and rain on this engine),
  capturing the model's state on the decision date
  (`outlookBaseAndSnapshot`, [model.md §2.16](./model.md)); then every
  level × year is one member run over the season only, from that snapshot
  (`runOutlookMember`), each stored as it finishes;
  the engine's `summariseOutlook` is the result. A member the engine
  refuses is stored as failed and the outlook carries on. At most 240
  member runs, each a season-long run, in one transaction: on the
  synthetic test catchment 12 years × 4 levels take about 35 ms of engine
  time (388 ms before snapshots); the cap keeps a long record inside the worker Lambda's 300 s. `progress`
  after each member, no cancel, at most 2 pending per user.
- **Dedupe**: at most one *pending* (queued, or failed and waiting to retry)
  job per `(project, dedupe_key)`, and a pending job isn't claimed while one
  with its key is running. That departs from the roadmap's index over
  `('queued','running')`: with that one, new data arriving *during* a re-run
  would be dropped as a duplicate of the run already reading the old data.
  Here it queues, and runs once the first finishes. If the running one then
  fails in a way worth retrying, it can't go back to pending beside the newer
  job, so it is finished as `dead` ("… (a newer job with the same key is
  queued)") and the newer one does the work: logged as `job_superseded`, not
  `job_dead`, so no alarm or `job_dead` alert (`jobs/runner.ts`
  `recordFailure`). A running job handed back (`JobRelease`) while a newer
  one with its key waits is superseded the same way: going back to `queued`
  would break the same index, and until 2026-11 the throw ended the tick each
  time the job was claimed again.

Adding a kind: write `jobs/handlers/<kind>.ts` with `defineHandler({ role,
payload, run })` (`jobs/registry.ts` documents the contract) and list it in
`jobs/handlers/index.ts`. The kind must be one of the table's CHECK list,
which already names every step-2 kind (`feed_fetch`, `feed_ingest`, `rerun`,
`alert_eval`, `report_render`).

### Automatic runs

New data runs the model by itself when a project opts in (roadmap WP-2.11;
`backend/src/series/newData.ts`, `backend/src/runs/autoRun.ts`,
`042_auto_rerun.sql`). Off by default: `settings.autoRun = { enabled,
debounceMinutes, publish }` (defaults `false`, `15`, `'never'`), set in
Settings → Automatic runs.

- **One hook for every source of new days**:
  `series/newData.ts` `onSeriesDaysChanged(db, projectId, { seriesId, kind,
  name, daysChanged, via })`. A person's merge or whole-series replace
  (`via: 'user'`), a data feed's merge or its confirmed replacement swapping in
  (`'feed'`) and an API key's ingest (`'api_key'`, WP-2.9) call it inside the
  write's transaction, only when days changed, so an idempotent re-send
  queues nothing. It returns when the re-run is due (ISO), or null when the
  project has automatic runs off: the `rerunQueuedFor` the merge routes
  answer with. A restore isn't new data and doesn't call it.
- **Debounce, maximum wait, dedupe** (`app_enqueue_rerun`, `SECURITY
  DEFINER`): one pending `rerun` job per project (the shared `rerun` dedupe
  key, which the dedupe index scopes per project), due `debounceMinutes` from
  now. Each later call pushes the pending auto re-run back, never past its
  `created_at` + 2 h, so a logger that sends every few minutes still gets a
  run at least every two hours. A pending manual re-run, or one failed and
  waiting to retry, is left alone (it reads the inputs when it runs); a
  re-run that is running doesn't count, so data that arrives mid-run queues
  another, which the claim holds back until the first finishes. The
  function reads `settings.autoRun` itself (so a key's transaction, which
  can't see the project, can queue too), with the same defaults as
  `resolveAutoRun`. Enqueues for one project serialise on an advisory lock.
- **Who it runs as**: `app_rerun_acting_user(project)`: the signed-in
  editor who wrote the data (for a feed, the feed's acting user), or for an
  API key's ingest the key's creator (`api_key.created_by`) while the
  transaction acts as a live key of the project; `job_enqueue` lets a
  `SECURITY DEFINER` caller with no signed-in user name the acting user (a
  plain insert with no user is still refused). Like any job, the re-run runs
  as that person under RLS and fails closed if they are no longer an editor.
  A key whose creator's account was deleted, or who was removed from the
  project or now holds less than editor there (414), has nobody to run as:
  the re-run is skipped (`rerunQueuedFor: null`) and the ingest still commits.
- **The run** (`jobs/handlers/rerun.ts`, payload `trigger: 'auto'`): does
  nothing if the project turned automatic runs off since; otherwise
  `executeRun(db, id, autoRunLabel, 'auto')`, labelled `Auto · data to
  <last recorded rain day>` (the last catchment or CHIRPS value: neither the
  forecast nor observed flow, which can run months past the rain), stored with
  `model_run.trigger = 'auto'`, then `trimRuns`, which caps each trigger
  apart: the newest unkept auto run replaces the older one, and never pushes
  a person's run out ([data-model.md](./data-model.md), **Run output volume**).
- **Scheduled forecast runs** (WP-2.12, `series/newData.ts`
  `queueForecastFor` → `runs/autoRun.ts` `enqueueForecastRun`): a forecast
  feed's (CHIRPS-GEFS) merge that changes days in the forecast series also
  queues a `rerun` job with `trigger: 'forecast'`, due after the same
  debounce, under dedupe key `forecast` (one pending per project, apart from
  the re-run's; a second issue before it runs joins it, and it reads the
  newest issue when it runs). **Only when automatic runs are on**
  (`settings.autoRun.enabled`): a scheduled forecast run is an automatic run,
  so it takes the same opt-in, and a project that turned them off since gets
  nothing when the job runs. It runs `executeRun(db, id, forecastRunLabel,
  'forecast')` (`Forecast · from <first forecast day>`), then `trimRuns`,
  which keeps the newest unkept forecast run, so daily issues never pile up.
  An issue the observed rain has overtaken (no forecast day after the last
  observed one) leaves nothing to run: the job ends done, with no run. Never
  auto-published, whatever `autoRun.publish` says: a forecast is guidance,
  and publishing one stays a person's act. A feed's new forecast days queue
  one; so does new **recorded rain**, whatever brought it (a key's push, a
  CHIRPS or gauge update, an upload): the auto re-run, when its project's
  newest forecast run was made before the catchment or CHIRPS rain last
  changed (`runs/autoRun.ts` `forecastRunBehindRain`), queues the forecast
  run again, since its history, and so its starting states, are out of date
  (after a logger outage it would run weeks of since-recorded days as dry).
  Observed flow only scores a run and queues none. A person who uploads a
  forecast runs it from the Runs tab (Run forecast); that run, like a
  scheduled one, queues the alert check (`runs/routes.ts`).
- **Publication stays a person's act** (roadmap D5): the Overview offers
  the editor "New auto run: publish?". A project may opt in to
  `publish: 'if_no_new_warnings'` (`publish/autoPublish.ts`): the auto run
  replaces the current publication, never the first one, when none of its
  self-checks failed and it raises no warning the published run didn't (the
  same sentence with other numbers or dates is the same warning), and no
  API key has pushed into a series too short for the outlier limit since
  the latest run a person made (`series.unchecked`, security.md § API keys),
  carrying
  the WUA's notice and next-update date over; the audit event says `auto:
  true`, and so does the publication (`run_publication.auto`, 141), which
  is what the `farms_short` alert watches: a publication no person made
  mails the WUA's staff when farms went short in its last week of data
  (issue #120). There is no "always".
- **Waking the worker**: a route wakes it after commit only when the re-run
  is due at once (a debounce of 0, handy in dev); a debounced one is found
  by the next poll (15 s locally) or the production tick (5 minutes) once
  due. An auto or forecast run queues `alert_eval` when the project has an
  alert on ([§ Alert emails](#alert-emails)).

### Alert emails

Roadmap WP-2.13 (`backend/src/alerts/`, `051_alerts.sql`, the `alert_eval`
job; [api.md § Alerts](./api.md#alerts), [security.md § Alerts](./security.md#alerts)).
Alerts are opt-in per catchment: nothing below happens for a project with
no rule switched on.

```mermaid
flowchart LR
  AR[auto / forecast run<br/>jobs/handlers/rerun.ts] --> Q
  PUB[publish or notice change<br/>publish/routes.ts] --> Q
  RULES[PUT /alert-rules] --> Q
  TICK[tick: app_alert_schedule<br/>hourly, and on a dead job] --> Q
  Q[[alert_eval job<br/>dedupe 'alert_eval']] --> EV[evaluate as the editor<br/>alerts/evaluate.ts]
  EV -- opens / clears --> E[(alert_event)]
  EV -- app_alert_fan_out --> D[(alert_delivery<br/>pending / digest)]
  D --> S[tick's send step<br/>alerts/send.ts]
  S -- as each recipient, RLS --> M[sendMail<br/>SES / Mailpit]
```

1. **Queue.** `alerts/queue.ts` queues an `alert_eval` (one pending per
   project) after an auto or forecast run (a forecast run made by hand
   too), after a person publishes or
   changes the restriction notice, and when an editor changes the rules.
   The tick queues the checks no run causes (a feed going stale or failing,
   dead jobs, a firing EWR forecast alert whose forecast's days have passed
   while no new forecast run came, 287) through `app_alert_schedule`: hourly
   for projects with those rules on, and at once for a job that just died.
2. **Evaluate** (`alerts/evaluate.ts`, as the job's acting editor under
   RLS). Values come from the current publication (dam level: the farm's
   published projection, and its published forecast's lowest), the newest
   forecast run (EWR days at risk; skipped while an API key's anomalous push
   is held, and while that run is behind the recorded rain: its
   `lastObserved` before the rain's last recorded day; Active alerts and
   the mails then say the firing event's forecast is out of date), the data feeds (staleness per feed, each at its own level) and
   the dead jobs. `alerts/rules.ts` decides
   with hysteresis: open an event on crossing, clear it only after recovery
   past the margin. A restriction notice is an event per change, new words
   under no restriction included; the notices standing when that shipped
   were recorded as already announced, unmailed (411). Each newly
   opened event is fanned out (`app_alert_fan_out`) to one delivery per
   recipient, `pending` or `digest` by their choice. Nothing is mailed here:
   the job holds no network I/O, and its writes commit with its "done".
3. **Send** (`alerts/send.ts`, the last step of every tick, so after the
   job committed). The kill switch first: `ALERTS_ENABLED=false` skips every
   waiting delivery. Then `app_alert_claim` moves each waiting delivery to
   the queue its recipient's choice now says (the mode at send time wins,
   370: right away → pending, once a day → digest; a line the cap put in the
   digest stays) and claims pending deliveries,
   turning those past the daily cap (5 since the last 06:00 in the project's
   time zone, 059_local_day) into
   digest lines; after 06:00 there `app_alert_claim_digest` claims each person's
   digest lines, one email per catchment, each person by one worker only
   (a per-person advisory try lock, 357, so two workers at once never split
   one person's lines over two digests). Each mail is built in a
   transaction **as its recipient** (`withUser`): `app_alert_my_mode`
   re-checks their access and choice, and RLS limits what the mail can say
   (a farmer's names only their farm). The unsubscribe token is derived
   there (`alerts/tokens.ts`; only the worker holds `ALERTS_TOKEN_SECRET`),
   and so is the "Was this useful?" token, whose row the recipient's
   transaction makes (`app_alert_answer_slot`, 151); the answer comes back
   through the public `POST /alerts/feedback`, never by tracking.
   The mail goes out after that transaction, and `app_alert_finish` records
   `sent`, `skipped` (why) or a retry.
4. **Purge.** The tick deletes deliveries after 180 days and events 180 days
   after they cleared (`app_purge_alerts`), and "Was this useful?" rows 30
   days after the mail if unanswered, an answer a year after it was given
   (`app_purge_alert_answers`).

The worker Lambda's metric line carries `AlertMailsSent` and
`AlertMailsFailed`; `infra/jobs.tf` alarms on an alert storm and on
failing sends.

**Bounces and complaints** come back the other way: SES's configuration set
publishes `BOUNCE` and `COMPLAINT` events to the SNS topic `ses-events`,
delivered raw to the SQS queue `mail-events`, which triggers the worker
Lambda (`infra/ses.tf`). The worker reads a record as an SES event only when
it came from that queue, and `mail/suppression.ts` flags the address
(`app_mail_suppress`, 057): that person's alert emails pause, with a banner
on their account and alert pages, until they turn mail back on. Locally,
`pnpm dev:mail:bounce <email>` runs the same handler.

## Data feeds

Rainfall and gauge flow that arrive by themselves (roadmap WP-2.10;
`backend/src/feeds/`, `018_feeds.sql`, the `feed_fetch` / `feed_ingest`
jobs). Every upstream a feed reads, with its licence, contact, access
pattern, the limits we keep to and its fallback, is in the source register,
[data-sources.md](./data-sources.md) (issue #604; a guard fails a host in
`FEED_HOSTS` or a `data_feed.source` value with no row there). A `data_feed`
row names a source, where to read it and the series it merges into:

| Source | Reads | Writes | Format (checked against the live sources, 2026-09) |
| --- | --- | --- | --- |
| `chirps` | CHIRPS v3 daily rainfall, 0.05° grid: the weighted mean of 1–100 listed cells in at most 25 rows (the catchment boundary's, area weighted, from Data → Data feeds → Attach a feed → Area: the catchment boundary: [maps.md § Rain from the boundary](./maps.md#rain-from-the-boundary)), or the area-weighted mean of every cell a bounding box overlaps (`config.bbox`, at most 100 cells in 25 rows), from one of v3's two daily products (`config.product`): `sat` (the default for a catchment feed, from 1998) or `rnl` (from 1981; the feeds a project sets up for its hydrological units read `rnl`, so each unit's record covers the whole 1991–2020 MAP period its rain level is computed over, issue #500 item 3, [maps.md § Rain for each unit](./maps.md#rain-for-each-unit), [model.md §2.4h](./model.md#24h-runoff-from-each-units-own-rain-engine--1780-issue-482)) | `rain_chirps_mm` (or `rain_catchment_mm`, which makes CHIRPS the catchment rain itself, used raw: [model.md §2.4b](./model.md#24b-chirps-fallback-bias-correction), issue #51), mm, labelled `CHIRPS sat` / `CHIRPS rnl` v3.0 | A GeoTIFF per day on data.chc.ucsb.edu. `sat`: `daily/final/sat/` once the month is final (about three weeks after it ends), else `daily/prelim/sat/` (two days after each pentad). `rnl`: `daily/final/rnl/` only, no preliminary product, published a month at a time with the `sat` finals (11–26 days after the month ends in 2026), so its newest day is 2–8 weeks old (on 2026-10-09 `daily/final/rnl/` ended at 2026-08-31 and `daily/prelim/sat/` at 2026-10-05). Float32, LZW, one row per strip, the image directory at the end, -9999 over the sea |
| `chirps_gefs` | The CHIRPS-GEFS v3 16-day forecast, same grid and cells (or box) | `rain_forecast_mm`, mm | One directory per issue date (around 09:20 UTC, some days hours later) holding 16 GeoTIFFs, written one after another over about a minute; today's issue, else yesterday's, and only a complete one |
| `ecmwf_ens` | The ECMWF ENS ensemble mean, 15 days from each 00 UTC run, from **our copy only** (`ecmwf/<issue>`, 0.1°): each feed cell's centre falls in a 0.1° cell, weighted as listed (same cells or box as CHIRPS) | `rain_forecast_mm`, mm, quantile-mapped to our rain once the operator's fit is in the copy, else labelled not yet calibrated | Zarr written by the Python ingest job from ECMWF's open data GRIB2 (`ingest/ecmwf_forecast.py`, below); no feed ever asks ECMWF |
| `agera5_et0` | Daily FAO-56 reference evapotranspiration from **our copy only** (issue #604 R5-E): AgERA5 v2.0 (`agera5_et0`, 0.1°) on the days its copy holds, else the ET₀ the ingest computes from NASA POWER's daily weather (`power_et0`, 0.1°) on the newest days; each feed cell's centre falls in a 0.1° cell, weighted as listed, cells with no value left out (same cells or box as CHIRPS, or the catchment boundary's own 0.1° cells, area weighted, from Data → Data feeds → Attach a feed → Area: the catchment boundary, `…/feeds/agera5_et0/from-boundary`: [maps.md § Rain from the boundary](./maps.md#rain-from-the-boundary)) | `evap_et0_mm`, mm/day, read by GR4J only under a monthly PE row (model.md §2.4a *Daily reference ET*) | Zarr written by the Python ingest job (`ingest/agera5.py`, `ingest/nasapower.py`); the feed re-reads the last 75 days, so a day POWER filled becomes AgERA5's once its month lands; a start date after yesterday reads nothing until it has passed, never a day before it |
| `dws` | A DWS gauge's verified daily mean flow | `flow_observed_m3s` (or reference / logger), m³/s | `HyData.aspx?Station=<code>100.00&DataType=Daily&…`: a `<pre>` holding a fixed-width `DATE     D AVG F/R  QUAL` table (date, flow in m³/s, quality code; a gap row leaves the flow blank and keeps the code); the site allows 20 years per request, the feed asks for two (`DWS_WINDOW_DAYS`, the window below). A start date after today asks for nothing until it comes. Only river gauges (third letter `H`, sent as `SiteType=RIV`): DWS's station catalogue lists only H codes as River and only R codes as Reservoir, archived pages ask for R stations with `SiteType=RES` and E with `MET`, and a reservoir's daily table (variable 100.00) is its spillway discharge derived from the dam level, not the river's flow, so `R`, `E` and every other letter are refused by the config schema (`DWS_RIVER_GAUGE`). Our network gets HTTP 403 from the site, so the request follows two open-source clients and the layout an archived page (web.archive.org, 2024) (see [followups.md](./followups.md)) |
| `station_api` | A rainfall station's own web API (issue #784; Data → Data feeds → Attach a feed → Weather station (API), on while `STATION_API_FEEDS=on`): any HTTPS URL the owner types, a template with `{station}`, `{start}` and `{end}`, and a key sent as a bearer token, a named header, a query parameter or Basic | `rain_catchment_mm`, mm | Whatever the provider answers, described by the owner as an engine `StationFormat` (`@water-management/engine/station-format`): CSV or JSON, daily totals or sub-daily readings summed into rain days (08:00 to 08:00 by default), a time zone (in one with daylight saving, a sub-daily time without an offset in the hour the autumn change repeats is told apart by record order: the answer's direction comes from its first and last unambiguous times, so oldest first the first record at that wall time is the earlier instant and the second the later, and newest first the other way round (issue #912); an answer whose direction can't be told (one record, or every time in the repeated hour) is read as oldest first; one in the hour the spring change skips fails the read naming the line; issue #908), a scale, missing markers, a decimal comma (under which a dot is a thousands separator only in whole groups, 1.234,5, and a value like 1.5 fails the read rather than landing as 15 mm; a day whose readings add up to 1000 mm or more fails the read too, engine 1.123.0, `STATION_MAX_DAY_MM`, lowered from 2000 so that a 0.254 mm bucket's 1.016 mis-read under a decimal comma as 1016 mm is caught, as is a wrong scale or a running total). The same parser reads the attach card's "Try it on a sample", so the preview and the feed never read one answer two ways |

- **A station API feed** (`station_api`, issue #784; `feeds/sources/station.ts`,
  `feeds/stationHttp.ts`, `feeds/credential.ts`, `feeds/stationFixtures.ts`):
  - *The window* (`fetch.ts` `stationWindow`): it ends on the newest rain day
    the station can have finished (`stationLastDay`: yesterday in the
    format's zone for daily totals, the last rain day whose end has passed
    for sub-daily readings, never after UTC today; the engine's
    `stationLastEndedDay`, the day `stationDays` cuts the written days at, so
    on a daylight-saving morning the window neither lags a day nor names one
    that hasn't ended), and the ingest counts a
    feed caught up from the same function, so a caught-up feed queues no
    other fetch. A first fetch starts on `startDate` or 90 days back. A
    fetch makes at most `STATION_MAX_REQUESTS` (24) requests, each asking
    for at most `maxDaysPerRequest` (default 31) days as the provider counts
    its limit per call, the slack below included: a time-written span's
    length, a date-written span's dates both ends included. A request whose
    slack reaches past its rain days (a time-written URL; a date-written
    sub-daily day ending on the next date) covers one rain day fewer, the
    next starting the day after it ends (`feeds/stationRequest.ts`
    `stationDaysPerRequest`), and saving a feed refuses a limit of 1 day that
    no such request can keep to. Requests go one after another, at most about
    one a second to a host (`hostPacer`, its own pacer, never CHC's). A longer
    backfill walks a window at a time as DWS's does: a window that can't
    reach the end starts the day after the newest day or the last day read
    (`last_meta.through`), so days with no readings never loop; the window
    that reaches the end re-reads `revisionDays` (default 7) before the
    newest day. Readings from all the requests are merged (two answers
    disagreeing about one reading fail the fetch) and summed into days over
    the whole window, and only days that have ended are written. A running
    total's day whose first reading has nothing before it to rise from is a
    gap, so a re-read never writes a short total over a stored day; so is
    every day from a missing reading to the next reading read when they fall
    in different days (the rise holds rain no reading split), and so (engine
    ≥ 1.119.0) is every day from the one after the last reading read through
    the next reading's when the logger sent nothing at all for a whole rain
    day between them (readings 12 on the 1st and 20 on the 3rd: the 2nd and
    the 3rd are gaps, never 0 and 9 mm), unless the total didn't change
    across the silence (no rain fell, so the silent days follow
    `noReadingsMeans`). A day of missing readings is never 0 mm, whatever
    `noReadingsMeans` says. When `urlTimeFormat` writes a time (`iso`,
    `epoch_s`, `epoch_ms` or a pattern with `HH`), `{start}` asks from an
    hour before the window's first instant and `{end}` runs an hour past its
    last (`STATION_TIME_SLACK_MS`): an API that reads either end as exclusive
    would otherwise drop the reading stamped exactly there (the first
    interval of readings stamped at their start, at 08:00; a daily total
    stamped at local midnight; the last interval of readings stamped at their
    end), and that day would be written short with no gap, over a complete
    stored day on a re-read, or as 0 mm under `noReadingsMeans: 'zero'`. A
    running total, whose range already starts an hour early so its first
    rise has a reading to rise from, asks an hour before that. Readings
    outside the window's rain days are ignored, so the extra hours write no
    extra day. A date pattern names the first and last days themselves.
  - *Request volume*: anyone with an account may point a feed at any URL, so
    a backfill's windows chain ten minutes apart
    (`STATION_BACKFILL_NEXT_SECONDS`, not CHIRPS's minute), and after three
    windows in a row that wrote no day of rain (`STATION_EMPTY_WINDOWS_MAX`,
    counted in `last_meta.emptyWindows`) the chain stops and the backfill goes
    on at the daily fetch, its read position still moving. The worst case for
    one feed is 24 requests a window × 144 chained windows a day = **3,456
    requests a day**, reached only while every window holds rain (a real
    record being backfilled, at most a 20-year start date's ~7,300 days, so
    about two days at one day a request); over an empty answer it is 3
    windows (72 requests) the first day and 24 a day after, plus any Run now
    (rate limited per feed). A failing fetch
    stops at its first failed request and retries on the scheduler's backoff
    (15 minutes doubling, an hour and at least its `Retry-After` after a
    429/503, hours after a refused key).
  - *The guard* (`stationHttp.ts`): the one feed path that asks a URL a
    person typed, from a fetcher with open egress. https on port 443 only,
    no `user:password@`; the host resolved at connect time and the whole
    name refused when any of its addresses is loopback, private,
    link-local (the metadata and Lambda runtime APIs), CGNAT, multicast,
    reserved or an IPv6 form carrying one of those; IP literals checked
    before the request; at most 3 redirects, all within the URL's own
    origin (one to another site fails, naming that site, so the key is never
    sent anywhere the owner didn't type); a 30 s deadline, an 8 MB cap, no
    compression, the owner's extra headers validated. HTTP 401 or 403 is the
    key refused (`FeedKeyRefusedError`): stored with `FEED_REFUSED_PREFIX`, so
    the feed backs off for hours rather than locking the owner's account at
    the provider. Messages never carry the URL's query, the key or an
    answer's body; the key is scrubbed from anything that could have echoed
    it, and an unexpected error is logged by name, code and stack frames
    only (`fetch.ts` `fetchFailure`).
  - *The key*: sealed by the API to the fetcher's public key
    (X25519 + HKDF + AES-GCM, bound to the feed's id) and stored apart
    (`data_feed_credential`, [data-model.md](./data-model.md)). The fetch
    job carries the sealed bytes in the `FetchRequest` (`feedId`,
    `credential`) unopened; only `runFetch` opens it, in the fetcher Lambda
    (its runtime secret `FEED_CREDENTIAL_PRIVATE_KEY`, loaded at cold start)
    or the local worker inline. A key needed but not saved, or one that won't
    open, fails without asking the API (`FeedKeyError`, stored as "the
    feed’s key can’t be used: …, Replace key"). In production a station feed
    goes through the fetcher (`FEED_FETCHER=sqs`), in its own FIFO message
    group per host (`station:<host>`), never CHC's or DWS's, and takes no
    CHC slot. A project has at most 2 station fetches out at once
    (`STATION_FETCHES_PER_PROJECT`, `app_begin_station_fetch`, 363): a
    further one goes back to the job table, its attempt given back, and asks
    again in 30 s, so one project's slow hosts can't queue all its feeds
    ahead of another project's ([security.md § Station API
    feeds](./security.md#station-api-feeds), "The fetcher's capacity"). The fetcher logs a refused key as `key_refused` and a key
    problem as `credential`, with fixed labels (`lambda-fetcher.ts`
    `failureDetail`).
  - *The fixtures* (`FEED_SOURCE=fixtures`): a synthetic station API on
    `station.example`, answered in process through the real guarded client:
    `/v1/daily.json` (JSON daily totals, `start`/`end` as YYYY-MM-DD),
    `/v1/5min.csv` (5-minute readings, `from`/`to` in epoch seconds),
    `/v1/keyed/daily.json` (only with the fixture key
    `fixture-station-key-0001`, as a bearer token, `X-Api-Key`, `api_key` or
    Basic user `fixture`), and `/v1/denied` (401), `/v1/moved` (a redirect to
    another site), `/v1/loop`, `/v1/page` (HTML), `/v1/throttled` (429) for
    the failures. Invented rain keyed to the date, so a feed attached today
    shows recent days. Any other host fails, saying it needs
    `FEED_SOURCE=live`.
- **Rain for each unit** (issue #482, `feeds/fromUnits.ts`,
  [maps.md § Rain for each unit](./maps.md#rain-for-each-unit)): one CHIRPS
  feed per land unit, its cells the unit's map parcel's (area weighted, as the
  boundary's) and its `config.unit` naming the unit and the parcel version.
  Each writes the unit's own `rain_chirps_mm` series (`site_node_id` = the
  unit, 209_unit_rain_series; [data-model.md § Unit rain
  series](./data-model.md#unit-rain-series-209_unit_rain_seriessql)), which a
  run reads under `rain_chirps_mm@<unit id>` (every run with land units:
  Per unit, the only method from engine 1.109.0). The fetch, the ingest and the health are those of any CHIRPS
  feed; the series is created sited before the first fetch, and a trigger
  sites it again if the feed ever recreates it. The feeds count against the
  60-feed cap like any other.
- **A bounding box** (`config.bbox`, `{ south, west, north, east }` in
  degrees; `feeds/config.ts` `bboxCells`) is expanded, before every fetch, into
  the 0.05° cells it overlaps. CHIRPS cell edges fall on multiples of 0.05°
  (the grid starts at 180° W and 60° N / S), so a box edge on a grid line adds
  no sliver cell (a 1e-6-cell tolerance absorbs float error). Each cell is read
  at its centre and weighted by the share of it inside the box × cos(its
  latitude), so the mean is area weighted. At most 100 cells in 25 rows: a
  fetch reads one strip per grid row per day, so the worst case costs what 25
  listed cells in 25 rows do; a bigger box is a `400`. A sea cell inside the
  box fails the fetch, as a listed one does, rather than shrink the area the
  mean covers; its message says to shrink the box, list cells, or leave out
  sea cells. **`skipNoData: true`** (a box only; listed cells stay strict)
  is that opt-in for a coastal catchment: cells reading no data are left out
  and the others' weights renormalised (`sources/chirps.ts` `NoDataPolicy`).
  The fetch still fails when no cell has data, and when the set of cells with
  data changes between two days of one fetch: the sea mask is static, so a
  land cell going no-data is a corrupt or changed grid, not the sea. The
  result's meta records `cellsUsed`, how many of the box's cells had data,
  and the ingest carries it forward in `last_meta` (`feeds/ingest.ts`
  `checkCellsUsed`, an integer from 1 to the box's cells): an answer with
  another count than the previous fetch's is refused as a failed fetch that
  writes nothing, naming both counts. A fetch checks only its own days, so
  that is what catches a land cell lost between fetches. Saving a new box
  is the way out: a config change clears `last_meta` (`data_feed_stamp`),
  so counting starts afresh; over a record the feed wrote it is another
  area, so the owner confirms re-reading that record over it (an area
  replacement, below). The card shows "3 of 4
  cells with data". A day with no data in any cell after another day of the
  fetch had some is reported as a corrupt or changed file, not the sea.
  `sat`'s final and preliminary products are assumed to share the sea mask:
  a coverage difference between them would fail the fetch until the final
  is out.
- **The GeoTIFFs are read with HTTP range requests** (`feeds/sources/tiff.ts`,
  no dependency): the header, the image directory at the end of the file,
  then one ~16 KB strip per grid row a cell falls in. A global day is 15–70 MB;
  a fetch reads a few tens of KB per day. The reader refuses anything outside
  that layout (BigTIFF, tiles, a predictor, another sample type, a GDAL
  scale / offset, GeoKeys other than geographic WGS 84 in degrees) rather
  than guess, matches `GDAL_NODATA` as the float32 it was stored as, places a
  PixelIsPoint tiepoint at the pixel's centre (GeoTIFF 1.0 § 2.5.2.2), and
  snaps the float32-rounded 0.05° pixel scale, which otherwise drifts a whole
  pixel across the grid.
- **Parsers fail loudly.** A changed page, a corrupt grid, a cell over the sea
  or outside the grid: the fetch fails with a message we wrote
  (`feeds/errors.ts`), nothing is merged, and the feed shows as failing. Each
  DWS check's message starts with a fixed text (`DWS_FORMAT_FAILURES`,
  `sources/dws.ts`), so the fetcher logs which check failed as the failure's
  `detail` (`no data table`, `columns changed`, …) without the page's own
  text. The DWS site's Kisters ScriptServer error page, sent with HTTP 200,
  is not a format failure: it is the site's backend down (both open-source
  clients read it so), a `FeedServerError` (a `FeedUnavailableError`;
  `unavailable` in the fetcher's log, `detail` `ScriptServer error page`),
  stored as "the source had a server error (the DWS site answered with its
  ScriptServer error page instead of data), so the feed tries again later"
  and retried on the scheduler's backoff (15 minutes, doubling up to the day).
  Production's first DWS fetches (2026-10-26, #92) got this page, then logged
  as `format` with no detail. A DWS row without a usable value (blank, text or
  negative, such as -999), or with a quality code that says the data is missing
  (`DWS_GAP_CODES`), is a gap, never a zero. The row reading lives in the
  engine's pure `@water-management/engine/dws` (`parseDwsRow`, `dwsTableText`),
  shared with the manual series import (`frontend/src/lib/series/dws.ts`), so
  a hand-uploaded DWS export and the feed read the same table the same way; a
  synthetic export both are tested on is `packages/engine/fixtures/dws-daily-export.txt`.
- **The window.** CHIRPS reads from 50 days before its newest day to
  yesterday, so final values overwrite preliminary ones, at most 120 days per
  fetch from CHC (whole calendar years, up to ten, when the feed reads our
  copy: § Our copy of the rain data); the first fetch reads 60 days, or from the feed's `startDate`. GEFS
  reads the newest complete issue and merges all 16 days, so each issue
  replaces the last from its issue date on; one caught half-written is never
  merged (the fetch falls back to yesterday's, or fails and retries). DWS asks for at most two years a request (`DWS_WINDOW_DAYS`, 730 days;
  the site allows 20, which is what both open-source clients ask for, but
  production's first ten-year request got the ScriptServer error page twice,
  and from outside South Africa we can't tell whether the span was to blame),
  so a first fetch's 10 years, or an earlier `startDate`, is walked a window
  at a time, the backfill chain below queuing each next window a minute
  later (six requests for ten years). It re-reads a year before its newest
  day (verified data is revised in arrears) only in the window that reaches
  today: as much of that year as still lets the window end today, so a
  caught-up feed's daily window (newest day, months behind, less a year, to
  today) is one request. A window that can't reach today starts the day after
  the newest day (or the last day read), so a backfill moves a whole window
  each fetch. Rows the page dates outside the window, or after today, are
  dropped (`outside`).
  A feed's `startDate` is a floor for every fetch, not just the first: the re-read
  never reaches before it, where the series may hold the owner's own data.
  Each successful answer records the last day it asked for (`last_meta.through`):
  when the next window would end without reaching a day after it (a backfill
  starting before the station's record, or a gap longer than one window), the
  window starts from there instead, less the re-read, so it moves past days
  with no data rather than asking for the same empty window forever (#29).
  A final CHIRPS value is never revised, so the re-read skips the days
  already final (#69): the answer reports the last day of the leading run
  it read from the final product (`finalThrough`; for `rnl`, every day;
  through the cell cache, the worker computes it from the cache itself), the
  ingest keeps it as `last_meta.finalThrough` once it has checked the claim
  (a day of that answer, from the window's first day, with a value on every
  day up to it; the previous marker carries on while it reaches the day
  before the window), and the next window starts the day after it (one day
  at least, the cap counted from there). Changing the feed's place,
  product or series clears `last_meta`, so the marker starts again.
  The marker can also fall **more than 50 days** behind the newest day:
  CHC publishes a month's finals around the 20th–25th of the next, so a
  month's first days wait about 55 days. Then the window starts the day
  after the marker instead (`fetch.ts` `chirpsPendingFrom`), so those days,
  still preliminary in the series, are read again and take their finals,
  and the ingest never moves the marker past a day the window didn't read
  while it may still be preliminary (`finalThroughAfter`). Before issue #604
  R3-C the window started 50 days back regardless and the marker jumped to
  the answer's claim, so a month's first days could stay preliminary for
  good. Both the CHC path and the copy path take the window from here. The
  reach is `CHIRPS_FINAL_REACH_DAYS` (100): a day still not final after
  that (one with no value blocks the marker) is given up and the window
  goes back to the 50-day re-read, and a backfill through empty days
  (#29, readThrough) keeps moving rather than being pulled back.
  A fetch also reads only what can have changed (`fetchChirpsCells`,
  the cell cache's fetch below; `fetchChirps` for a request without cells): CHC
  publishes a month's finals together (`rnl`'s with `sat`'s), about three
  weeks after it ends, so it probes the finals from the window's first day (that day alone, then
  six at a time) and stops after a batch whose last day has none in a month
  whose finals may still be coming (ended less than 45 days ago,
  `CHIRPS_FINAL_EXPECTED_DAYS`); every later day goes straight to the
  preliminary product (`sat`) or isn't asked for (`rnl`, `probeFinals`). A final missing from an older month is a gap in the
  archive, so the probing goes on past it and the later finals are read as
  finals; the marker stops before the gap, so that day is probed again each
  fetch. A preliminary value is published once and only replaced by the
  final, so a day the cell cache (below) already holds as preliminary for
  every cell reads only its final file, and still counts in `prelimDays`.
  On the fixtures a caught-up feed's daily fetch goes from 194 range
  requests to 3 (`sat`) and from 158 to 1 (`rnl`: the day after the
  marker, not out yet; reading every day to yesterday asked for a month of
  files that can't be out) (`fetch.test.ts`).
  **What this gives up:** a day before the final marker is never read
  again, so a feed day deleted or overwritten there (an upload over it, a
  restore) is not refilled by the feed; before #69 any day in the last 50
  was. Changing the feed's place, product or series clears the marker, and
  re-attaching the feed reads its whole window again (from the cell cache,
  below, so without reading CHC again).
- **The CHIRPS cell cache** (issue #482 part A, `208_chirps_cell_cache.sql`,
  `feeds/cellCache.ts`, `feeds/cellCacheStore.ts`). A CHIRPS feed no longer
  reads its own days: each of its cells is a cell of the one global 0.05° grid
  (`chcCell`: row 0 at 60° N, column 0 at 180° W, by the reader's own rule
  for a point on a cell edge), and each cell's days are kept once for every
  project in `chirps_cell_year`, a row per origin, product, cell and year
  holding 366 float32 values (null not fetched, NaN no data) and whether
  each came from the final file (`final`, per day). So a
  second project's feed, or a second unit's, over the same cells costs no
  download. A fetch:
  1. works out the feed's cells and its window (as above);
  2. reads the cache for them and plans each day (`planFetch`): skip it when
     every cell holds it final, read only its final file when every cell
     holds it (some only as preliminary), else read it; only the cells not
     final on every day are asked for (`FetchRequest.cells`: the cells as
     `[row, column]` and one character per day). When nothing needs
     reading, no request goes out at all: the job computes the feed's days
     from the cache at once (in production it still records itself as the
     feed's newest fetch, so a late answer to an older one is dropped);
  3. the fetcher reads those cells at their centres (`fetchChirpsCells`,
     the same final-probing as before) and answers **each cell's own
     values**, never the mean (`CellsResult`: per day `f` final, `p`
     preliminary or `-` not read; a value is the float32's bit pattern, so
     the worker gets back the exact number the file held, and -1 is no
     data; `tags`, since 210, the final file's tag per final day). The
     largest answer, 100 cells × 120 days, is about 135 KB, inside SQS's
     256 KB;
  4. the ingest checks the answer (its days inside the window, its cells the
     feed's own, its product the feed's) and merges it through
     `chirps_cache_merge`, which takes it only from a running job of that
     CHIRPS feed, checks every value again and never replaces a final value
     with a preliminary one; a refused merge is rolled back to a savepoint
     and recorded as a failed fetch;
  5. computes the feed's days from the cache (`seriesFromCache`) with
     gridMean's own arithmetic (`meanOf`: the weights, the listed-sea-cell
     refusal, the `skipNoData` mask and `cellsUsed`, the rounding to 0.01
     mm) into the answer the ingest has always taken, and merges it as
     before: prelim → final, `finalThrough` (here the worker's own: the
     leading run of days final in every cell, so there is no fetcher claim
     to check), `feed_stage` replacements, the
     windows and health don't change. A day any cell lacks is a gap; a day
     any cell holds only as preliminary is preliminary.

  `sat` and `rnl` are separate rows, never spliced. The `origin` column
  keeps the fixtures' synthetic values (`FEED_SOURCE=fixtures`) apart from
  the real files' (`chc`), so a database that ran on the fixtures never
  serves them to a live feed: an inline fetch merges as what `FEED_SOURCE`
  reads, and the production fetcher's answers (always live) as `chc`.
  Readers (a run's reference cell and rainfall stations, runs/referenceCell.ts,
  on the API and the worker alike) read the origin `FEED_SOURCE` names, so
  every production Lambda that reads the cache sets `FEED_SOURCE=live`, and
  the production check refuses one that doesn't (config/production.ts). Lazy
  and global: any cell in 60° S – 60° N fills on first use. Because unit
  feeds over shared cells cost almost no download, a project may have 60
  feeds (`MAX_FEEDS`, feeds/routes.ts; 20 before the cache), enough for a
  CHIRPS feed per hydrological unit (issue #482). The meta records
  what the source read this time (`daysRead`, `cellDaysRead`; 0 when the
  cache had it all). A fetcher answer to a request without `cells` (sent by
  a worker before 208 and still in flight while a release rolls out) is the
  mean, as before, and is ingested as it was; the other way round, a
  request with `cells` reaching a fetcher from before 208 is refused as
  invalid and the feed retries 15 minutes later. A window the cache held whole
  asked CHC for nothing, so a backfill's next window follows in 5 s
  (`CACHED_NEXT_SECONDS`) rather than a minute, in the same worker
  invocation (the tick waits for it, § Background work).
- **Re-checking finals** (`210_chirps_final_recheck.sql`; `feeds/cellCache.ts`
  `RECHECK_*`, `cellCacheStore.ts`, `ingest.ts refreshRevisedDays`). CHC
  rewrites published final files in place with no version bump (the 2024
  dailies in 2025-12, the COGs in 2026-04, the annual NetCDFs in 2026-08),
  so a cached final can go stale. Each final file the cache reads has a row
  in `chirps_file` with its **tag**: the response's ETag (CHC's nginx sends
  `"<mtime>-<size>"`), else `lm:` + Last-Modified (`http.ts fileTag`; every
  range read of one file must carry the same tag, or it was rewritten while
  being read and the fetch fails as unavailable). Per file, not per cell
  row: one file covers every cell. The re-check rides on CHIRPS feed fetches,
  since in production only the fetcher Lambda reaches CHC and only a running
  feed job may write the cache:
  1. the `feed_fetch` job claims its share (`chirps_recheck_claim`): up to
     10 days to read again at its cells (their stale days first, then
     untagged files they hold final: rows cached before 210) and, when the
     feed is caught up, up to 40 tagged files to HEAD, any cells', not
     checked in 90 days, oldest checked first. A claimed file is leased to
     the job for 30 minutes (`claim_until`), so two fetches never take the
     same one and a fetch that never answers frees it soon; its
     `checked_at` moves when the answer is applied. With such work the
     request goes out even when the window needs nothing (its plan all
     skips);
  2. the fetcher HEADs (a request with no body) and reads those final files
     (`recheckChirpsFinals`), only on the CHC host (`FEED_HOSTS`, every
     redirect checked), and answers `CellsResult.recheck`. A HEAD or read
     that fails is left out and counted (`meta.recheckFailed`), never
     failing the feed's own fetch: its claim simply comes due again;
  3. the ingest applies it after the merge (`chirps_recheck_apply`): a
     claimed file whose tag changed marks **every** cached final of that day
     stale (`chirps_cell_stale`, whichever feed's cells), a preliminary value
     never; a day read again replaces its cells' finals (the **only** path
     that replaces a final, and only for days this feed's own fetch claimed
     or its cells hold stale: `chirps_cache_merge` now keeps a cached final
     over a different one and puts its file first in the re-check, so a
     rewrite seen by an ordinary read is handled the same way), and is no
     longer stale for those cells. Every day whose values changed is logged
     in `chirps_revision` (cells changed, the tags before and after);
  4. every CHIRPS ingest recomputes, from the cache, the logged days its
     feed hasn't seen (by the writing transaction's id from
     `last_meta.revisionXmin` to the oldest transaction still running, so a
     row committed late is never skipped; at most 400 days an ingest) and
     merges them into its series: only days the series holds, on or after
     the start date, and only the feed's own (`feedId`), with a
     `series.merged` History event carrying `chirpsRevision` (days, first,
     last). So every feed over a rewritten cell is refreshed, also one whose
     cells another feed read again; a run's inputs change with the series
     (its hash), and the run comparison's input diff shows the days. A
     staged replacement waits for its swap;
  5. a feed whose cells still hold stale days, or whose refresh stopped at
     400 days, fetches again in a minute (`BACKFILL_NEXT_SECONDS`); otherwise
     the cycle goes at the feeds' daily pace.

  Locally the fixtures tag each file by its bytes, and
  `FEED_FIXTURE_REWRITE=1` serves the finals `chirps-rewrite.json` names
  (100–120 days back, ×1.25) rewritten at the same URL, so the whole loop
  runs offline ([run-locally.md § Data feeds](./run-locally.md#data-feeds);
  `feeds/recheck.db.test.ts`). In a release, a request with `recheck` that
  reaches a fetcher from before 210 (or an answer with `tags` a worker from
  before 210 receives) is refused as invalid, and the feed retries 15
  minutes later, as with 208. Requests and cost:
  [deployment.md § Data feeds](./deployment.md#data-feeds).

  **A revision of our copy** (issue #604, `245_mirror_revision.sql`) enters
  the same loop without a feed: once CHIRPS is read from the copy, the
  worker's tick (R2-D, with no user) reads each product's manifest and,
  when its revision is newer than `mirror_manifest`'s, calls
  `app_mirror_apply_revision` (`feeds/mirrorRevision.ts`). It marks every
  cached final of the changed days inside the copy's region stale, as a
  changed HEAD tag does in step 3, and records the revision; steps 1, 3 and
  4 then re-read those days from the copy, log what really changed in
  `chirps_revision` and refresh each feed's series. Details and bounds:
  [data-model.md § Mirror revisions](./data-model.md#mirror-revisions-245_mirror_revisionsql-246_mirror_revision_partssql).

- **The rain data copy (in progress, issue #604).** `backend/src/mirror/`
  reads and writes our own copy of CHIRPS for the D1 region (10–41° E,
  35.5–8° S, 620 × 550 cells): Zarr v3 arrays through zarrita (exact pin)
  from `MIRROR_URL` (`file:///abs/path` locally, `s3://bucket[/prefix]` in
  production, through `@aws-sdk/client-s3`), float32, gzip, NaN for the sea
  and for any chunk never written. The finals (`rnl`, `sat`) are laid out
  (year, day of year[366], lat, lon) in (1, 366, 20, 20) chunks, so index 365
  stays NaN in a year with no 29 February; the preliminary days (`prelim`,
  later `gefs/<issue>`) (day, lat, lon) in (1, 110, 124) chunks. Each product
  has a `manifest.json` beside it (revision, `finalThrough`, `prelimThrough`,
  the upstream files with a hash of their values, each revision's changes),
  validated on read and write (`manifest.ts`). zarrita's gzip only decodes,
  so `store.ts` registers a `node:zlib` codec before any array opens.
  `readCells(store, product, cells, window)` answers in the fetcher's
  `CellsResult` shape: a day is `f` when the product's manifest says its
  finals reach it, a `sat` day after that `p` when the `prelim` manifest's
  does, else `-`, and on a day read a NaN is no data (-1). A finals
  manifest's `finalThrough` is the end of the **contiguous** run of months
  its files (CHC's byMonth files, each URL naming its month) hold from the
  first one copied, never the newest day seen: after a partial backfill plus
  the newest month, the months between read as `-`, not as final no-data the
  cell cache would keep for good. The ingest writes it that way, a manifest
  claiming more is refused, and a day before the first month held is `-`
  (`finalsCoverage`). A cell outside the
  region is refused (`MirrorOutsideRegionError`, a format error). Dev, CI and
  e2e read the committed synthetic copy, `backend/fixtures/mirror/` (~110 KB;
  the chunks of the fixture grid and the band of its size south of it,
  finals 2023–2025 and preliminary days to 2026-02-06, as the synthetic files
  stood on 2026-02-09), which `pnpm gen:mirror-fixture` writes from the same
  synthetic GeoTIFFs `FEED_SOURCE=fixtures` serves, so a read from the copy
  is the files' value bit for bit (`mirror/readCells.test.ts`). The files'
  cover (20.5–25.4° E, 20.0–34.0° S) takes in the synthetic DEM's catchment,
  so the feeds Start from the map creates there fetch offline too; a cover
  cell reads its value from the band, so widening the cover writes no chunk. Production
  stays on `chc` until the cutover ([§ Our copy of the rain data](#our-copy-of-the-rain-data)).
- **The worker reads the copy** (issue #604 R2-C, D3) when `CHIRPS_SOURCE`
  is `mirror` (`mirror/source.ts`: the default in dev, CI and e2e; production
  is `chc`, Terraform's `chirps_source`, until the cutover). A CHIRPS
  `feed_fetch` plans as before (`planFetch`), then reads the cells and days
  the cache lacks from the copy **inside the job** and merges them through
  `chirps_cache_merge` in the same transaction (`feeds/fromMirror.ts`): no
  `FetchRequest` and no SQS round trip, even with `FEED_FETCHER=sqs`. One job
  reads one fetch window, and that window is not CHC's 120 days (sized for
  asking CHC at a request a second, and for an answer that rides SQS): it
  runs from its start through the 31 December of a later year, or
  yesterday, so it reads each of the copy's one-year chunks of finals once
  (`fetchWindow`'s `copyYears`). How many years is `copyWindowYears`
  (`feeds/fetch.ts`): 500 cell-years a window (`COPY_CELL_YEARS`), at most
  ten (`COPY_MAX_YEARS`), at least one, so a feed of up to 50 cells (the
  boundary feeds' 4–17 among them) reads ten years a window and a 100-cell
  one five. Measured on the fixture copy through the queue (2026-11-02, the
  dev laptop), a window's job costs about 5 µs a cell-day: 17 cells × 10
  years ~0.6 s, 50 × 10 ~1.1 s, 100 × 5 ~0.9 s, against the worker's
  ~240 s tick budget; the cap is there to keep short the one transaction
  that holds the cache rows another feed over the same cells waits on. The
  answer is checked against `CopyCellsResult` (years, at most 500
  cell-years; an answer from the fetcher stays held to `CellsResult`'s 120
  days, `ingestResult`'s `fromCopy`), and merged a calendar year a
  `chirps_cache_merge` call (`cellCacheStore.ts mergeCellCache`, which
  splits every answer so, a 120-day one crossing New Year too, so every
  merge locks year, then cell, then that year's files). Nothing external
  was asked, so a backfill's next window is due at once
  (`COPY_NEXT_SECONDS`, 0, `feeds/ingest.ts`) and the same worker
  invocation goes straight on to it: a backfill from 1981 is five windows,
  a few seconds of the worker's time (`fromMirror.db.test.ts` runs a
  17-cell one through in one tick). Fair to other work all the same:
  claims take the oldest `run_after` first, and the next window's dates
  from when it was queued (§ Background work), so a job queued while a
  window ran goes before it. A day the copy doesn't hold yet reads as
  `-`, as a day CHC hasn't published, and a later fetch reads it. No copy at
  all (no manifest, `MirrorNotReadyError`) writes nothing, not even the
  re-check's claims (a savepoint taken before `chirps_recheck_claim` is
  rolled back, so no untagged file's day sits under a 30-minute lease with
  nothing read), and records only the attempt (`last_attempt_at`): no
  failure, no backoff, the same window next time. A cell outside the
  region fails the feed with a message naming
  the region. The re-check keeps only its re-reads: a stale day (a revision
  of the copy, 245) is read again from the copy and applied through
  `chirps_recheck_apply`; nothing is HEADed. Finals from the copy are tagged
  `mirror` in `chirps_file`. The cache origin follows `FEED_SOURCE`: `chc`
  for a live copy, `fixtures` for the committed one, which fixtures mode
  re-dates to today ([run-locally.md § Data feeds](./run-locally.md#data-feeds)).
- **Merging** goes through `series/merge.ts mergeSeries`, the same path as
  `POST /projects/:id/series/merge`, with `keepOnNull`: a day the source has no
  value for never erases one already there. **A feed replaces only the days
  it wrote itself** (#30, `031_feed_days`): on a day the source has a value,
  the feed writes it if the series is empty there or holds a value this feed
  wrote (so final CHIRPS replaces preliminary, and a re-read revises), and
  otherwise keeps what is there, an upload's or an import's, counting those
  days in `last_meta.kept` (the feed card's "N days kept your own values").
  The series row remembers which days its feed wrote (`time_series.feed_id`
  and `feed_days`, a `datemultirange`, [data-model.md § Feed days](./data-model.md#feed-days-031_feed_dayssql)),
  changed in the same locked write as the values. A user's write takes days
  back: `POST …/series/merge` releases the days it sends and `PUT` the whole
  series, even where the value is the same, so from then on the user's value
  wins. Removing the feed, or pointing it at another series, releases all its
  days there: they become ordinary data that any later feed keeps. Days a
  feed wrote before `031` are nobody's. Days outside the fetched window are
  never touched, and no other series is. To compare your own record with a
  feed side by side, give the feed its own series name (its `targetName`);
  attaching it to a series that already has data asks first, since the two
  records would mix. The merge and the feed's health
  commit in the job's transaction, as the job's acting user. A forecast
  result is keyed by its issue date (`meta.issued`, which its days must start
  on, 16 at most); one older than the issue the feed last merged (the
  `ingest-results` queue does not keep order) is dropped, series untouched
  and only its check time (`last_attempt_at`) recorded, so an older forecast
  never overwrites a newer one. Re-reading an
  unchanged window (CHIRPS does, every day) leaves the series row alone, so
  its `updatedAt` ("new data since the last run") moves only when a value
  does. An answer with a day after the newest the source can have (today, or
  a forecast's 16th day, UTC) is refused whole and recorded as a failure: it
  would otherwise pin the feed's newest date, which only moves forward, in
  the future.
- **One product and version per series** (issue #40 part c,
  `032_series_provenance.sql`). A series records which product and version
  it holds (`time_series.product` / `product_version`, [data-model.md §
  Series provenance](./data-model.md#series-provenance)). CHIRPS v2.0 and
  v3.0 differ by an era-dependent factor, and v3.0's `sat` and `rnl` daily
  products share the pentad totals but not the daily timing, so splicing any
  two of them puts a break in the record that the double-mass check (model.md
  §2.10a) blames on the catchment, and the monthly CHIRPS factors (§2.4b)
  are fitted across it. So a CHIRPS feed reads **one product end to end**
  (never `rnl` before 1998 and `sat` after: a record that must start before
  1998 uses `rnl` throughout; a `sat` feed's `startDate` can't be before
  1998-01-01), labels a series it creates with what it writes, and **never
  merges into a series that holds values of another product or version, or of
  an unrecorded one**:
  - attaching, re-targeting or switching the product of a feed onto such a
    series answers **409** (`details.code: series_version`, what the series
    holds and what the feed writes) unless the owner sends
    `replaceSeries: true`. The Settings panel asks first;
  - a fetch into such a series (one uploaded or relabelled after the feed was
    set up) is a **failed fetch** that writes nothing and says why, until an
    owner confirms;
  - the confirmation (`data_feed.replace_series_from`) names what the series
    held when the owner confirmed (`CHIRPS/2.0`, `''` for unrecorded), and
    restarts the feed's history like a re-target, so it fetches from its
    start date. **A replacement is a full backfill**, never a shorter record
    or a partial overwrite: the feed starts at the series' first day with a
    value (filled in when the owner gave no start date; a later one is a
    409), and a series reaching before 1998 can only be replaced by `rnl`
    (409 for `sat`).
  - **The replacement is staged** (`feed_stage`, 032). The backfill's windows
    build the new record in the feed's stage while the live series keeps its
    old values and label, so a run in the meantime (hours: a window a
    minute, 70 new days each) uses the whole old record, never a partial new
    one. The feed shows `rebuilding` (how far it has got; health `pending`,
    reason `rebuilding`, or `stale` / `rebuild-stalled` after a day without
    growing), the series list marks the series `rebuilding`, and the Runs tab
    says runs use the current series until it completes. When a window
    reaches the newest day the source can have, the ingest **swaps the stage
    in whole**, in one transaction: the series becomes the new record in the
    feed's version, the old values and label are kept as a `feed_replace`
    series revision (restorable from the History tab), `series.replaced` is
    logged with the version change, the confirmation is used up
    (`app_feed_replace_done`) and the stage deleted. While the series holds
    anything else (it was relabelled since), the fetch is refused again and
    the stage waits. Withdrawing the confirmation (`replaceSeries: false`),
    a new one, re-targeting or a new config discards the stage
    (`data_feed_stamp`); removing the feed takes it with it.
  - **A new series never takes over unseen** (issue #561). A run reads the
    first series of each kind by name, so attaching or re-targeting a feed
    into a new series that would sort ahead of one holding a record answers
    **409** (`series_takes_over`, `feeds/routes.ts refuseTakeOver`): name it
    to sort after, or replace that record as above. The boundary's feed
    names its series that way itself and offers the replacement as a choice
    ([maps.md § Rain from the boundary](./maps.md#rain-from-the-boundary)),
    and a run warns when another series of its CHIRPS kind spans more of it
    than the one it read.
  - **New cells re-read the record** (296_feed_area_replace, the durable fix
    for #326 B-rain's "new cells only into an empty series"). A gridded feed's
    days (`chirps`, `agera5_et0`) are the weighted mean of its cells, so new
    cells (another box or list, the catchment boundary's (its feed's
    `config.boundary` mark records the outline's hash, so only a reshape, not
    a rename or a relink, proposes them again: [maps.md § Rain from the
    boundary](./maps.md#rain-from-the-boundary)), a unit's redrawn parcel; `config.ts sameArea`: the same grid cells with the same shares of
    the weight and the same sea-cell rule is the same area) never merge onto
    days it wrote over its old ones. A save giving such a feed new cells while
    its series holds days it wrote (`feed_days`) answers **409**
    (`series_area`) unless the owner confirms (`replaceSeries: true`;
    `routes.ts areaCheck`): `data_feed.replace_series_from` becomes
    `area:<product/version>` (`area:` for reference ET), and
    `replace_config_from` keeps the config its record was read over. The feed
    starts at its first own day (a later start date is a 409
    `series_backfill`) and backfills the record over the new cells into its
    stage exactly as above, at the source's own pace and limits (CHIRPS from
    CHC a 120-day window a minute, or 5 s when the cell cache holds it,
    through the polite client, [data-sources.md](./data-sources.md); from our
    copy whole years a window, the next due at once;
    reference ET a year a fetch from our copy only), while runs read the old
    record whole. The stage records which product each reference ET day came
    from (`feed_stage.agera5_days` / `power_days`). When caught up, the swap
    (`series/replace.ts replaceFeedRecord`, in the ingest's transaction)
    replaces **only the feed's own days**: a day a person wrote or edited
    (not in `feed_days`; `hand_days`) keeps its value, as every feed merge
    keeps it, and an old-area day the new record has no value for is
    cleared. The feed's days become the stage's span less those, the
    product days (`feed_agera5_days` / `feed_power_days`, 292) are rebuilt
    from the stage's, the old values are kept as a `feed_replace` revision,
    and `series.replaced` is logged with `area: true`. The version stays what
    it was. Withdrawing (`replaceSeries: false`) discards the stage and puts
    the old cells back; saving the old cells withdraws it too. So the
    boundary's feed can take over the default series: when a catchment
    CHIRPS feed writes the record runs read, the boundary's **Replace** gives
    that feed the boundary's cells this way ([maps.md § Rain from the
    boundary](./maps.md#rain-from-the-boundary)), and **Rain for each unit**
    re-reads a unit's record after its parcel is redrawn. A version
    replacement, by contrast, still replaces the series whole: its days are
    all of another version. Before 296 an `agera5_et0` feed was never
    "caught up" (its window ends yesterday; the check wanted today), so it
    queued another fetch a minute after every one; it now stops at
    yesterday, as CHIRPS does.
  - The replacement changes the forcing: the next run's CHIRPS factors are
    fitted on the new values, the fit record flags "forcing changed since
    fit" (its `forcing.chirpsSource` no longer matches, model.md §2.10b), and
    the run comparison says the version changed ([run-comparison.md](./run-comparison.md)).
    Refit before relying on the parameters.

  A series whose version was never recorded can be labelled without touching
  its values (`PATCH /projects/:id/series/:seriesId`), which is how an owner
  vouches that it already is what the feed writes.
- **Backfill continues at once.** A fetch whose window stopped short of the
  newest day the source can have (CHIRPS and DWS windows are capped: 120
  days for CHIRPS from CHC, up to ten calendar years from our copy, two
  years for DWS) queues the feed's next fetch a minute later
  (`BACKFILL_NEXT_SECONDS`, feeds/ingest.ts; 5 s, `CACHED_NEXT_SECONDS`,
  after a CHIRPS window the cell cache held whole; at once,
  `COPY_NEXT_SECONDS`, after one read from our copy) instead of waiting for the
  schedule, so a long backfill (a replacement, or an early start date) goes a
  window at a time rather than a window a day. Each CHIRPS window starts
  after the final days before it (the window, above), so a backfill of final
  days moves on a whole window. "Run now" while that fetch waits makes
  it due now (`app_feed_fetch_now`, 032).
- **"Run now" is rate-limited per feed** (111, `app_feed_take_run_now`): a
  token bucket of 6 presses, one back every 10 minutes (`RUN_NOW_RATE`,
  feeds/routes.ts). Only a press that queues a fetch or pulls a waiting one
  forward takes one; a press onto a fetch already due changes nothing and
  takes none. Past it the route answers `429` with `Retry-After` and rolls
  the press back, so a stuck button or a script can't queue a fetch (and its
  upstream requests) every few seconds.
- **Schedule.** Every feed runs daily (111_feed_daily_only): no source
  publishes more often (CHIRPS daily at most, CHIRPS-GEFS one issue a day,
  verified DWS flow months behind), so the old hourly schedule only re-read
  the same days 24 times. Every tick lists the due feeds (`app_due_feeds`,
  `SECURITY DEFINER`): enabled ones not scheduled within a day. The e2e
  suite's tick scoped to its test's project (`worker.ts --once --project`)
  lists only that project's due feeds, filtered in SQL before the limit
  (its `p_projects`, 322), so no other spec's new feed gets a fetch queued
  that nothing runs; production's tick lists every project's.
  A CHIRPS-GEFS feed is instead due once the latest 12:00 UTC has
  passed since it was last scheduled (438_feed_slot_gefs_noon.sql; 08:45 in
  027, when CHC published around 08:30 UTC): CHC now publishes around 09:20
  UTC and the copy holds the issue after the GEFS pass's 09:38–11:38 runs, so
  an earlier fetch reads yesterday's. For each feed the
  tick opens one transaction **as the feed's acting user** (the owner who
  last saved it), claims it (`app_claim_feed`, stamping `last_scheduled_at`,
  under a `FOR NO KEY UPDATE` row lock since 322: the `FOR UPDATE` it took
  before deadlocked with a "Run now" that had queued its job first and then
  checked the bucket's foreign key with `FOR KEY SHARE`, issue #784)
  and queues its `feed_fetch` under RLS, so the claim and the job commit
  together: a failure between them rolls the claim back and the next tick
  tries again, and one feed's failure doesn't hold up the rest (#32). A
  failing feed retries sooner: 15 minutes after one failure, doubling up to
  the day (2 hours, doubling, when the source refused it with HTTP 403; an
  hour, doubling, and at least its `Retry-After`, when it throttled with
  429 or 503; Throttling below). When that is (`app_feed_next_attempt`,
  243_feed_next_attempt.sql, last defined in 377_feed_throttle_backoff.sql,
  the same rule `app_feed_is_due` now reads) is
  the feed list's `nextAttemptAt`, and a failing feed's card says it ("It
  tries again after 10:13."; ui.md § Data feeds). **A feed whose fetch is
  still out is not due** (276, `app_feed_fetch_out`): in production a fetch
  sent to the fetcher (`fetch_job_id`, below) holds the feed until its
  answer is applied, or for a day at most (an answer lost for good), so the
  scheduler never sends a second request that would supersede the first.
  CHC's fetches go one at a time and a 120-day CHIRPS window takes 8–10
  minutes, so with a dozen CHIRPS feeds an answer takes about two hours to
  come back; before 276 a failing feed was due again every 15 minutes
  meanwhile, every answer was dropped as `not_awaited` (so the cell cache
  never took its days, each request re-read all 120 days from CHC, and the
  failure and its 15-minute backoff never cleared), and the fetch-requests
  queue grew without end (production, 2026-10-28 to 29: 98 requests, CHC's
  slot held around the clock). "Run now" still sends a newer request (its
  token bucket bounds it), and the feed list's `nextAttemptAt` is the
  earliest time, which a fetch still out pushes back to its answer. If the acting user is no longer an editor, the enqueue is
  refused, the feed records it (`app_feed_schedule_failed`, keeping the
  claim), and it shows failing until an owner saves it.
- **Health** (`feeds/health.ts`), shown in Data → Data feeds: `ok`,
  `failing` (the last fetch failed), `stale` (the newest day is older than the
  source normally lags: 12 days for CHIRPS `sat`, 62 for CHIRPS `rnl`
  (`CHIRPS_RNL_STALE_AFTER_DAYS`: a month plus the release delay, as it has
  no preliminary files), under 12 days ahead for the forecast, 240 days for
  DWS; a feed's `staleAfterDays` overrides; `feedStaleAfterDays`), `pending`
  (not fetched yet, or not since a new place or series was saved),
  `disabled`, and `copy-behind` (a CHIRPS feed read from our copy whose copy
  is late, [§ Our copy of the rain data](#our-copy-of-the-rain-data)). A feed
  not fetched two days after it was attached or changed is
  stale ("the background worker may not be running"); which of the two it
  says goes by the instants (`updated_at` against `created_at`), so a feed
  attached and changed on one day says "changed". A project with the
  `data_stale` or `feed_failing` alert on emails its owners and editors
  ([§ Alert emails](#alert-emails)); `data_stale` also watches each series
  an API key sends (a logger pushing to `/ingest`, which has no feed):
  days with no new value, from its last non-blank day (141, issue #120).

Where the fetch runs depends first on two flags (issue #604; Terraform's
`chirps_source` and `dws_source`, [deployment.md § The
cutover](./deployment.md#the-cutover)):

| `CHIRPS_SOURCE` | `DWS_SOURCE` | CHIRPS, CHIRPS-GEFS | DWS | Per-feed path (`FEED_FETCHER`, queues) |
| --- | --- | --- | --- | --- |
| `chc` | `live` | fetcher (CHC) | fetcher (DWS) | on: `sqs`, both queues (production until the cutover) |
| `mirror` | `live` | our copy, in the worker's job | fetcher (DWS) | on, for DWS only |
| `chc` | `store` | fetcher (CHC) | our store, in the worker's job | on, for CHIRPS only |
| `mirror` | `store` | our copy, in the worker's job | our store, in the worker's job | **off**: no `FEED_FETCHER`, no queues, no SQS triggers (`infra/feeds.tf` `local.per_feed_fetching`) |

A source the copy or store serves never reaches the SQS or inline path,
whatever `FEED_FETCHER` says (`jobs/handlers/feed-fetch.ts`, tested in
`feed-fetch.cutover.db.test.ts`). The fetcher Lambda stays in every row for
its scheduled modes (the daily ingest, the GEFS pass, the weekly DWS pass).
And on Lambda only the fetcher may make a live request at all: the API and
worker carry `FEED_SOURCE=live` (it names the cell cache they read) and the
worker's bundle holds the inline path local dev uses, so neither setting
nor bundle can keep them off CHC and DWS; `feeds/http.ts`
`assertLiveFeedRequestsAllowed` refuses `liveHttp` on Lambda unless the
process is the fetcher (`allowLiveFeedRequests`, called once at the
fetcher's init), and a fetch job that meets the refusal dies at once naming
the cause, never retried. That is a runtime check rather than a module
reachability test because the worker legitimately bundles the inline path.

For a source still fetched per feed (`FEED_FETCHER`, `jobs/transport.ts`):

- `inline` (the default: local, CI, e2e): the `feed_fetch` job fetches and
  merges in one transaction. `FEED_SOURCE=fixtures` (the default) answers the
  sources' URLs from `backend/fixtures/feeds/`: an invented grid re-dated to
  today and encoded as real LZW GeoTIFFs in the CHC layout (`sat` from 1998,
  `rnl` from 1981 with the pattern a day later, as its daily timing
  differs), and a synthetic
  DWS page replayed over the requested window. No network.
  `FEED_SOURCE=live` in a gitignored `.env.development.local` tries the real
  sources.
- `sqs` (production): the worker has no internet, so `feed_fetch` sends a
  versioned `fetch` message to the `fetch-requests` queue. The **fetcher
  Lambda** (`lambda-fetcher.ts`, outside the private VPC, no database; in
  production behind one fixed address, deployment.md § Fixed egress) fetches with
  `FEED_SOURCE=live` and sends the result as an `ingest` message to
  `ingest-results`. The worker checks that it answers a real `feed_fetch` job
  of that feed (`app_feed_fetch_job`), queues a `feed_ingest` job as that
  job's user, and the job validates the result (`FetchResult`) before
  merging (a CHIRPS answer's cells into the cell cache first, above). A
  result for a feed saved with new settings since the fetch is dropped. The queue can redeliver and reorder, so before sending, the
  `feed_fetch` job records itself and its window on the feed
  (`app_begin_feed_fetch`, `029_feed_fetch.sql`), and the `feed_ingest` job
  claims and clears that record (`app_take_feed_fetch`): only the newest
  fetch's answer applies, once, and an older fetch's late answer or a
  redelivery is dropped with the series and health untouched (#31). That
  record is **committed on its own connection before the request is sent**
  (as `report_render` commits its render token): `app_take_feed_fetch` sees
  only committed rows, and a failed fetch answers in a third of a second, so
  an answer could otherwise beat the `feed_fetch` job's commit, or meet a job
  that rolled back after sending, and be dropped as if it were stale. The
  feed then never showed the failure ("not checked yet"). A send that fails
  withdraws the record (the job's retry makes it again), so the feed isn't
  held as "a fetch is still out". Every dropped answer is logged as
  `{"event":"feed_answer_dropped","feedId","fetchJobId","reason","ok"}`
  (`feed_gone`, `feed_off`, `feed_changed`, or `not_awaited`: a newer fetch
  went out, or it was applied already). Every
  answer (inline too) is checked against the window it asked for, which comes
  from our side, never from the answer: a day outside it (the forecast aside,
  keyed by its issue) refuses the answer whole as a failed fetch.
- **Throttling.** CHC asked us (2026-10-27, issue #604) to read **one file
  at a time, about one request a second in total across all our Lambdas,
  with a contact email in the user agent**. Their bot protection
  (CrowdSec) blocks a public address for hours above about 2 requests a
  second sustained, each repeat block longer; a block can also look like
  403 or timeouts. They also said then that they answer 429 past 20 open
  connections per address, but corrected that on 2026-11-10: the 429s we met
  from 2026-11-05 came from a cap on concurrent heavy downloads shared by
  all addresses, which one user could fill. They added per-address limits
  that day and recommend a sleep and retry after a 429
  ([data-sources.md § chirps](./data-sources.md#chirps), Contact).
  The old fetcher read six files at a time with two fetcher Lambdas
  (about 3.6 requests a second) and was blocked. Their download guide asks
  for 0.5 s plus up to 0.5 s of jitter between requests
  (<https://github.com/chc-ucsb/chc-data-download#downloading-politely>). Five
  pieces keep to it:
  - **Pacing, per process.** The live client (`feeds/http.ts` `hostPacer`)
    holds, per host, at most one request in flight and starts each request
    at least 1 s plus 0–0.5 s of random jitter after the one before
    (`PACE_MIN_SPACING_MS`, `PACE_JITTER_MS`), every redirect hop included.
    It is shared by every client in the process, so a warm fetcher keeps its
    pace across invocations, and another host (DWS) waits for nothing.
  - **One fetch per host, across instances.** `fetch-requests` is a FIFO
    queue, and the fetch job sends each request in its source host's
    message group (`chc` for CHIRPS and CHIRPS-GEFS, `dws`; `fetchGroup`
    in `jobs/handlers/feed-fetch.ts`, deduplicated by the fetch job's id).
    SQS hands Lambda one message of a group at a time, so however many
    instances run, CHC sees one fetch, paced as above: about one request a
    second in total. A DWS fetch doesn't wait behind a CHIRPS backfill.
    Reserved concurrency 1 was not the lever: an SQS trigger's
    `maximum_concurrency` is at least 2, and a reservation below it
    throttles the trigger, each throttled receive counting towards the
    DLQ's 5. The trigger stays at 2 with 2 reserved (`infra/feeds.tf`), and
    the two groups cap it without throttling. Since an in-flight FIFO
    message holds its group, the queue's visibility is twice the fetcher's
    900 s timeout rather than the other queues' six times (no throttled
    receives to absorb).
  - **One process at a time, across Lambdas.** The fetcher is not CHC's
    only client: the Python mirror-ingest Lambda (`ingest/`) asks it for
    `rnl` and `sat` every night and for hours during a backfill, each
    paced to about a request a second, so while both ran CHC saw about 2 a
    second. Both take one shared slot before asking CHC anything:
    `ingest-state/hosts/chc/lease.json` in the mirror bucket
    (`feeds/hostSlot.ts`, `ingest/lease.py` `hold_host`), created with S3's
    `If-None-Match: *`, taken over from a dead holder with `If-Match` on its
    ETag, released by its owner at the end. Its expiry is the holder's own
    deadline (the Lambda's time left) plus a minute, so no renewal is
    needed and a Lambda killed by its timeout frees it a minute later. Held
    by the other side, nothing waits on the fetcher's per-feed path: the
    fetch answers `{ok: false, deferred: "host_busy"}` at once (the message
    answered and deleted, no receive counting towards the DLQ, no
    `feed_fetch_failed`), and the worker's `feed_ingest` releases the
    feed's fetch and queues it again in `HOST_BUSY_RETRY_SECONDS` (120),
    the feed's health untouched. The fetcher's scheduled passes (preliminary
    days, GEFS), with no retry but their next run, reserve the next turn
    (`reserved.json`, renewed at each look every 15 s; never over another
    waiter's live reservation, behind which they just wait) and wait until
    150 s before their deadline (`takeHostSlotWaiting`,
    `HOST_SLOT_PASS_WORK_MS`), about 12 minutes of the fetcher's 15: long
    enough to outlast one per-feed CHIRPS fetch, which holds the slot 9–12
    minutes, while the reservation keeps the next fetch from taking the
    freed slot first (on 2026-11-01 the old three-minute wait, with no
    reservation, lost to back-to-back fetches and skipped the day). The
    reservation is withdrawn once the pass holds the slot or gives up.
    Still held at the wait's end, the pass skips the run
    (`stopped: "host_busy"`, logged, no lag datapoint that run). A backfill month raises `HostBusy`, which the state
    machine retries every 2 minutes for an hour; a daily `rnl`/`sat` run
    reserves the next turn and waits the same way, until 160 s before its
    deadline (`lease.hold_host_waiting`, `DAILY_RUN_WORK_S`), then ends
    quietly, and ends at once while a backfill execution holds it. A backfill execution keeps the slot for its whole run
    (every month the same owner, kept through the pauses, released by the
    state machine's last step; `lease.hold_host_for_backfill`), so the
    fetches defer for hours and resume after it; a backfill month waiting
    for the slot reserves the next turn (`reserved.json`), which every
    other taker yields to (deployment.md § Backfill); a taker never yields
    to a reservation with its own owner token. A month CHC kept
    answering 429 or 503 fails with `RetryLater`, which the state machine
    retries 15, 30, 60 and 120 minutes on; its hold lapses during those
    waits (it is kept only through the pause plus 5 minutes), so the
    fetcher's fetches may run then, and the retry takes the slot back. A slot that can't be read or written fails the fetch
    closed ("the request slot could not be taken"); CHC is never asked
    without it. With no `MIRROR_URL` (a local run, the tests) there is no
    slot and nothing changes; with a `file://` one it is the same file,
    written whole (a temporary file hard-linked or renamed into place, so no
    reader sees an empty body). A 403 still stops whichever run met it.
  - **One file at a time.** `CHC_CONCURRENCY` (1) is the default for every
    CHC read (`fetchChirps`, `fetchChirpsCells`, `fetchGefs`,
    `recheckChirpsFinals`); DWS is one page per fetch.
  - **A time budget instead of a timeout.** At about a request a second a
    CHIRPS day is 3–10 requests for one cell (a final file, and a
    preliminary one when the final isn't out) plus one per extra grid row of
    a box, so a 120-day window over a box no longer fits in an invocation. The fetcher tells the fetch its deadline (`runFetch`'s
    budget), and a cell-cache fetch reads day batch by day batch until the
    next might not fit (less than twice its slowest batch, and at least
    `CUT_RESERVE_MIN_MS`, 15 s, left), then answers the days it finished:
    `read` shorter than the plan. The ingest takes that as a shorter window
    (`cutWindow` in `feeds/ingest.ts`), records its last day as `through`,
    and the backfill goes on after it a minute later, rather than the fetch
    failing at the deadline and asking for the same window again. The first
    batch always runs, so every fetch moves on at least a day. A cut fetch
    skips the re-check of cached finals, and the re-check stops starting
    HEADs and reads when time runs short (left out, not counted as failed;
    their claims come due again). A forecast is used whole: 16 files, each
    2 requests plus one per grid row of the feed's cells, so a box of 25
    rows takes about 9 minutes, inside the fetcher's 900 s; reading two
    issues of such a box (a partly published one, then yesterday's) doesn't
    fit, answers "did not answer in time", and retries in 15 minutes, by
    when the issue is whole. A backfill from 1981 is now slow: a 120-day
    window of one cell's finals takes about 10 minutes, so a record from
    1981 about a day per cell set; a box over several grid rows (a request
    per row per file) is cut short and takes several times that
    ([deployment.md § Re-enabling the CHIRPS feeds](./deployment.md#re-enabling-the-chirps-feeds-issue-604)).
  - **The contact.** The user agent is `water-management-feeds/1
    (+https://github.com/jaredhoward-dev/project-water-management; <FEEDS_CONTACT>)`
    when `FEEDS_CONTACT` is set (`userAgent`): required on the production
    fetcher (`config/production.ts`: an address, not a reserved domain or a
    template's), set from Terraform's `feeds_contact`, optional elsewhere.

  The fetcher's scheduled passes (preliminary days, GEFS; `ingest/daily.ts`
  `pacedHttp` with its `retry`) wait out a 429 or 503 and ask the same
  request again: the `Retry-After`, else `THROTTLE_DEFAULT_SECONDS` doubling
  (60, 120, 240 s; never shorter than the live client's pause on the host,
  below, so the retry really asks), at most 3 retries, each paced and
  counted like any request, and only while the pass's deadline leaves room
  for the wait plus a request's 20 s. Each 429/503 logs a
  `mirror_ingest_throttled` line (product, URL, status, attempt, the
  `Retry-After` or `absent`, the wait, whether it retries). One that
  outlasts them ends the run as below. The Python ingest does the same
  (`ingest/polite.py`): every retry, of a 429/503, a short body or a
  connection that can't be opened, is made only while the wait plus one
  request's 120 s timeout still leaves the job's reserve of the Lambda's
  time, each reserve holds one such request at least, and no request (the
  other ECMWF copy's, a mid-step one and each CDS API call included) starts
  with under its timeout plus the job's `finish_s` left (30 s for one AWS
  call that must follow, more for ECMWF and the CDS jobs; the table is in
  `ingest/README.md`), so a host that hangs ends a run as
  `RetryLater`, never as a Lambda timeout. A body that trickles in under
  the per-read timeout has a deadline too: each attempt reads its body
  only until the invocation is down to what the job's reserve holds
  besides one request (and for one timeout at least), then ends as a body
  that ended early. A download reaches its file only by a rename once it
  is whole, so a failed one leaves nothing behind, and Earthdata Login's
  token calls (IMERG) are gated on the same budget. The attempt's deadline
  is over the response's status line and headers as well (2026-12-26): a
  server that accepts the connection and trickles them is cut there, as a
  connection that timed out, not left to the Lambda's timeout. The floor is
  looked at with the request (the pacing pause counted), and a daily CHIRPS
  run that loses its margin between getting CHC's slot and the listing
  request ends `busy` with nothing asked, not as an error. Still outside:
  boto3's calls (botocore's own timeouts), the name lookup, and the connect
  and TLS handshake, which are bounded per socket operation only
  ([ingest/README.md](../ingest/README.md), the time bound).

  In the per-feed fetch, an HTTP 429 or 503 is a `FeedThrottledError` (a
  `FeedUnavailableError`, `throttled` in the fetcher's log): the fetch fails
  at once and starts no
  further reads (`mapLimit` stops on the first failure), and the live client
  asks that host nothing more for its `Retry-After` (60 s without one, at most
  15 minutes, `THROTTLE_*` in `feeds/http.ts`), remembered across a warm
  Lambda's invocations, so the fetches queued behind it (in the pacer, too:
  the pause is checked once a request holds its slot) fail without asking.
  The feed records the failure, its stored message naming the
  `Retry-After` the source sent ("… asked us to slow down and to wait 2
  minutes (Retry-After: 120 s) …", or that it gave none; `FeedThrottledError`
  in `feeds/errors.ts`; a fetch refused locally while the host is paused names
  the time left only when the source gave a `Retry-After`, never our own 60 s
  default, issue #898), and the scheduler backs a throttled feed off on its
  own floor: an hour, doubling, and at least that `Retry-After`, up to a day
  (`377_feed_throttle_backoff.sql`, issue #877); a success restarts the
  backfill chain. An HTTP 403 is a `FeedRefusedError` (also a `FeedUnavailableError`,
  `refused` in the fetcher's log), kept apart from throttling: CHC answers
  403 to an address it has blocked for volume (2026-10-25: each new
  fetcher environment, with its own outbound address, got through a fetch
  or two and was refused from then on), and the DWS site to addresses
  outside South Africa. A 403 carries no `Retry-After`, and a block doesn't
  lift in a minute, so the live client leaves the host alone for an hour
  (`REFUSED_PAUSE_SECONDS`) and the fetch stops: the refused environment
  stops asking, and a new one isn't held back. Since that pause is per
  process, the feed's stored message says so ("the source refused this
  server’s requests (HTTP 403): it may have blocked this server’s address,
  so the feed waits hours before asking again"), and the scheduler reads it
  (`app_feed_is_due`, 242_feed_refused_backoff.sql) to back the feed off 2
  hours after one refusal, doubling, capped at the day like any failure, so
  a refused feed still tries once a day. Other failures keep 15 minutes. A
  404 or 416 is still "not published", no failure and no pause.

The Data tab marks a series a feed wrote ("Written by the CHIRPS daily
rainfall feed", with a count when the feed wrote only some of its days):
`SeriesMeta.feed`, read from `time_series.feed_id` / `feed_days` under RLS
([ui.md § Data](./ui.md#data)).

The audit event per merge (`series.merged`) and the debounced re-run after new
data (WP-2.11) are built (see Merging above), and so is CHIRPS over a bounding box
(`config.bbox`, above).

### Our copy of the rain data

Issue #604's rule: the app never fetches from someone else's server because a
feed or a user asked. CHC refused our per-feed reads with HTTP 403 from
2026-10-25 (each feed range-read daily GeoTIFFs from rotating Lambda
addresses), so CHIRPS moves to one scheduled job of ours that copies the
region our projects use (D1: 10–41° E, 35.5–8° S) into our own bucket, and
every CHIRPS feed reads that copy. Round 2 builds the whole path **behind
`CHIRPS_SOURCE`**; production keeps reading CHC (`chc`, the default when
`FEED_SOURCE=live`) until the cutover (Round 3, [deployment.md § The data
mirror](./deployment.md#the-data-mirror)).

```
EventBridge, daily
  ├─► mirror-ingest (Python 3.14 container Lambda, outside the VPC)
  │     rnl, sat finals: CHC's byMonth NetCDF, one conditional GET a day, the new
  │     or rewritten month downloaded whole, subset to the region, hashed (D8)
  ├─► daily ingest (the fetcher Lambda's new mode, Node, outside the VPC)
  │     preliminary sat: only new daily TIFFs, the region's rows; drops days whose finals landed
  ├─► GEFS pass (the same mode, "pass":"gefs", 08:38–11:38 UTC hourly, then 14:38, 17:38, 20:38)
  │     the newest complete CHIRPS-GEFS issue, its 16 TIFFs' region rows; keeps 7 issues
  └─► indices pass (the same mode, "pass":"indices", 05:50 UTC; issue #620)
        NOAA CPC's ONI and AAO files whole, two requests; a new revision only on a change
  (once) backfill: Step Functions over the byMonth list from 1981, 1 at a time
                │  polite client: one User-Agent, conditional GETs, ~1 request/s, 403 = stop, a body short of its Content-Length = retry,
                │  429/503 = logged with its Retry-After, then RetryLater, which the state machine retries 15 min on, doubling, 4 times
                ▼
  s3://<project>-mirror-<account> (private, versioned)
        rnl/, sat/  (year, doy, lat, lon) Zarr v3 · prelim/, gefs/<issue>/ (day, lat, lon) · manifest.json each
        gefs/index.json (the issues held, newest first) · indices/{oni,aao}.json + manifest.json
                │
  worker (in the VPC, S3 interface endpoint)
        feed_fetch for a CHIRPS feed reads its cells' days from the copy in-process
        (no fetcher call), at most one year per job, into the chirps_cell_year cache;
        for a CHIRPS-GEFS feed, the newest issue's 16 days at its cells
        mirror tick: a manifest revision newer than mirror_manifest's marks the
        changed days stale, and feeds replay them (the re-check loop above)
                ▼
  chirps_cell_year ──► each feed's series ──► runs (unchanged)
```

- **The copy and its manifests.** Each product has a Zarr array and a
  `manifest.json` (`backend/src/mirror/`, the format above): the upstream
  files it came from with a hash of their values, `finalThrough` (the end of
  the contiguous months held) and, for `prelim`, `prelimThrough`, and a
  `revision` that moves only when values really change. The Python job
  (`ingest/`) writes the finals; the Node daily ingest the preliminary days;
  both validate the manifest the same way.
- **Feeds read it** when `CHIRPS_SOURCE=mirror` (`mirror/source.ts`
  `chirpsSource`, `MIRROR_URL`): `feed_fetch` reads the cells from the copy
  inside its job (`feeds/fromMirror.ts`) instead of sending a request to the
  fetcher, so a 1981 backfill takes minutes, not days. A day the copy
  doesn't hold yet is "not published yet", as a 404 was: no failure, no
  backoff. A product the copy doesn't hold at all (no manifest) is
  unavailable. The cache, the feed windows, the merge and runs don't change.
- **The forecast.** The fetcher's GEFS pass (`ingest/gefs.ts`, its own
  invocation `{"mode":"daily-ingest","pass":"gefs"}`) copies the newest
  complete CHIRPS-GEFS issue, today's else yesterday's, the rule the
  per-feed fetch kept: the 16th day's file first (CHC writes the days in
  order, so without it the issue isn't complete), then the other 15, each
  file's region rows in about 6 requests at one a second. A run cut short
  (throttled, or out of time) leaves `gefs/<issue>/progress.json`, the files
  it finished, and the next run of that issue reads only the others, unless
  the 16th day's file has changed since. The issue becomes
  `gefs/<issue>` (the daily layout, `firstDay` the issue date) with its
  manifest, and only once all 16 are written is it listed in
  `gefs/index.json`, newest first; the newest 7 are kept and older arrays
  deleted. It runs hourly from 08:38 to 11:38 UTC, before the forecast
  feeds fall due at 12:00, then at 14:38, 17:38 and 20:38 for a late issue
  (CHC has issued around 09:20 UTC since November 2026, some days hours
  later); a run that finds the day's issue held asks CHC nothing, and
  after a 403 (`gefs/refused.json`, the time CHC refused) neither does any
  later run that UTC day. With
  `CHIRPS_SOURCE=mirror` a `chirps_gefs` feed_fetch reads that issue at its
  cells in the job (`feeds/fromMirrorGefs.ts`, no fetcher call) and writes
  the forecast the per-feed fetch wrote: the same issue rule, the same mean
  (`meanOf`), the same result and ingest. A copy holding neither today's
  nor yesterday's issue is behind, not the feed broken: the fetch writes
  nothing and records only that it looked, and the forecast series keeps
  the issue it has. Locally the committed copy holds two synthetic issues,
  re-dated to today the way the synthetic files are.
- **The climate indices (issue #620).** The fetcher's indices pass
  (`ingest/indices.ts`, its own invocation
  `{"mode":"daily-ingest","pass":"indices"}`, `infra/climate_indices.tf`,
  off until `climate_indices_enabled`) fetches NOAA CPC's ONI and AAO files
  whole (`feeds/sources/cpc.ts`, parsed strictly), and writes each as the
  engine's `MonthlyIndexSeries` (`indices/oni.json`, `indices/aao.json`)
  only when its values changed, then `indices/manifest.json` last (URL,
  SHA-256, months held, revision, when fetched and changed), so a reader
  that follows the manifest never meets a file it doesn't describe. A 403
  or throttle ends the run; a file shorter than the copy's is refused. It
  publishes MirrorLagDays{Product=indices}. The **worker** reads the copy
  only for an outlook with the method `climateState`
  (`outlooks/store.ts`, `readClimateIndices`: each file checked against its
  manifest hash) before any member runs, and stores the manifest entries it
  read with the result ([api.md § Seasonal
  outlooks](./api.md#seasonal-outlooks)). Locally the committed copy
  (`backend/fixtures/mirror/indices/`) holds invented values, and
  `FEED_SOURCE=fixtures` answers CPC's two URLs with them
  ([data-sources.md § climate-indices](./data-sources.md#climate-indices)).
- **C3S seasonal forecasts in an outlook (issue #620 step 7).** The
  `mirror-ingest` Lambda copies them (`c3s/`, `c3s-hc/`, 1°,
  [deployment.md § C3S seasonal forecasts](./deployment.md#c3s-seasonal-forecasts)).
  The **worker** reads them only for an outlook with the method `c3s`
  (`outlooks/c3s.ts`, called from `outlooks/store.ts` before any member
  runs): `c3s/index.json`, the newest init with a system issued by the
  decision date, each member's slab of the cells under the catchment
  boundary (else the units' polygons), and that init month's hindcasts,
  summed into the engine's catchment monthly totals; then one engine call
  (`runForecastOutlook`) after the ESP members. A copy laid out otherwise
  fails the job; no forecast or no hindcast in the copy leaves the outlook
  the ESP alone with the reason. A hindcast is read from its monthly totals
  (`c3s-hc-monthly/<system>/<MM>`, (year, member, lead_month, lat, lon), one
  chunk per system, which the ingest writes beside each daily hindcast and
  derives for one held before it, a run at a time; issue #837) in one GET
  instead of one daily chunk per member per year (~600 a system); without
  them, or with them for other years or members, from the daily chunks,
  with the same totals to float32 rounding (`c3s.test.ts` compares both on
  the synthetic copy). Locally the committed copy holds invented members
  (`backend/fixtures/mirror/c3s/`, `backend/scripts/c3s-fixture.ts`), and
  ECMWF's hindcasts' monthly totals but not the Met Office's, so both paths
  run.
- **NEX-GDDP-CMIP6's monthly aggregates (issue #621 slice 2).** Not a
  scheduled product: the operator copies them once, in us-west-2 next to
  NASA's bucket (`ingest/cmip6_delta.py`,
  [deployment.md § NEX-GDDP-CMIP6 (one-off)](./deployment.md#nex-gddp-cmip6-one-off)),
  into `cmip6/<model>/<scenario>` groups (`pr_mm` monthly totals,
  `tasmax_c` and `tasmin_c` monthly means; (year, month, lat, lon) on a
  0.25° grid whose 110 × 124 cells tile D1) with `cmip6/index.json`. Each
  manifest file is one NEX daily file, with its release `version` and its
  global `license` attribute verbatim; both validators (`ingest/manifest.py`,
  `backend/src/mirror/manifest.ts`) hold the same rules. Nothing reads it
  yet (the future yield, slices 3–4). Locally the committed copy holds
  invented models SYN-A..C (`backend/fixtures/mirror/cmip6/`,
  `backend/scripts/cmip6-fixture.ts`).
- **ERA5-Land (issue #604 R4-A).** The Python ingest Lambda copies
  Copernicus's ERA5-Land daily total precipitation, about 5 days behind,
  into `era5l/`, the finals layout on the 0.1° grid (275 × 310, from 1950).
  ERA5-Land's points sit on x.x0°, so each cell is the mean of its four
  corner points (an area-conservative remap). The CDS queues requests, so a
  run submits one month's request and a later run collects it, never
  waiting inside the Lambda; the CDS key comes from Secrets Manager
  (`ingest/era5land.py`, `infra/era5land.tf`, off until `era5l_enabled`). A
  day is the UTC day: its total is the next day's 00 UTC step, so month M's
  request holds the last day of M−1 through the second-last day of M, and
  each manifest file is that request
  (`cds://reanalysis-era5-land/total_precipitation/YYYY-MM`, no ETag). Both
  manifest validators refuse a `finalThrough` past the contiguous run of
  days those requests hold, as they do for CHIRPS's months. The newest
  months are ERA5-Land-T, preliminary: the job asks for them again about two
  months later, and a change of values is a revision. The array carries
  Copernicus's attribution, which has to show wherever its values do
  ([data-sources.md § era5-land](./data-sources.md#era5-land)).
- **The recent days (IMERG Late, issue #604 R4-D).** The Python ingest
  Lambda copies NASA's IMERG Late daily rain for the last 10 days (about
  14 h behind) into `imerg_late/`, the daily layout on the 0.1° grid
  (275 × 310, chunk (1, 55, 62)), keeping 30 days; each day's manifest
  entry carries its version (`V07`, later `V08`), since bias correction is
  fitted per version. One CMR search a run names the granules and GES
  DISC's OPeNDAP returns region D1 only, with an Earthdata token read from
  Secrets Manager, or got from Earthdata Login's token API with the login
  stored there (`ingest/imerg.py`, `ingest/earthdata.py`, `infra/imerg.tf`, off until
  `imerg_enabled`). Nothing reads it yet: the engine will take a day from
  it only where CHIRPS has no preliminary value (R4-B).
- **IMERG Final, the whole record (issue #1007).** The same Lambda copies
  NASA's IMERG Final daily rain (`GPM_3IMERGDF`, gauge-adjusted, about 3.5
  months behind) from 1998-01-01 into `imerg_final/`: the **finals layout**
  on the same 0.1° cells as `imerg_late` (275 × 310, chunk (1, 366, 20,
  20), year axis from 1998), so a cell's 28 years are 28 chunk reads. V07
  covers 1998-01-01 to 2025-09-30; V08 days follow as GES DISC publishes
  them, and each day's manifest entry carries its `version`. Each run
  continues after `finalThrough` (the newest held day), pages CMR oldest
  first, asks OPeNDAP only for the days not held from the same granule, and
  writes a month at a time, so the ~10,100-day backfill is the same event
  repeated in 15-minute batches (`ingest/imerg_final.py`,
  `infra/imerg_final.tf`, off until `imerg_final_enabled`). Its held days
  are the days a file names, each on its own (a day NASA never published is
  a gap, not final no-data). A re-walk (`"from"`) takes a reprocessing.
  A land unit's IMERG reads it (below).
- **Final over Late, per day.** Where both IMERG runs have a day, a reader
  takes **Final**: a day `imerg_final` holds (a file names it) is read from
  `imerg_final` with that file's `version`; otherwise a day `imerg_late`
  holds is read from `imerg_late` with its own; otherwise IMERG has no
  value that day. Never a mix within one day, and never Late over Final.
  Final's manifest says which days it holds and Late's which it holds, so
  the rule needs nothing else; the series and the bias fits keep the run
  and the version apart (`IMERG Final V07`, `IMERG Late V07`, …) when the
  engine reads them.
- **A land unit's IMERG (issue #1007, engine ≥ 1.126.0).** A unit whose
  `settings.unitRain.satelliteUnits` choice reads IMERG has it filled into
  the cell cache on each fetch of the unit's own CHIRPS feed, over that
  feed's cells (`feeds/gapRainFill.ts` `fillUnitImerg`, after the gap-rain
  fill, in its own savepoints and time budget): `imerg_final` a year window
  at a time from 1998, newest first, `GAP_FILL_WINDOWS` a fetch, then
  `imerg_late`'s last 30 days; each outcome on the feed as
  `last_meta.gapImergFinal` / `gapImergLate` (437). A run reads it as
  `rain_imerg_mm@<unit>` by the rule above, Final where the cache holds the
  day, else Late (`runs/unitImergInput.ts`, from `loadLiveInput`), and the
  Data tab's preview reads the same through `GET …/feeds/unit-imerg`. Only
  for a unit that asks: the cache never holds IMERG no run reads.
- **Products and grids** (issue #604 R4-B; `mirror/grid.ts`
  `PRODUCT_GRIDS`, mirrored by `ingest/grid.py` `for_product`, so the
  writers and the reader share one definition). Every product holds the
  same region on its own grid, and each array's `grid` attribute and
  manifest carry the step, which the readers and writers check against the
  product's:

  | Product | Layout | Grid | Rows × columns | Daily chunk | Days held |
  |---|---|---|---|---|---|
  | `rnl`, `sat` | finals | 0.05° (CHC's) | 550 × 620 | (1, 110, 124) | through `finalThrough` (sat's preliminary days in `prelim`) |
  | `prelim`, `gefs/<issue>` | daily | 0.05° | 550 × 620 | (1, 110, 124) | through `prelimThrough` / the issue's 16 days |
  | `era5l` (ERA5-Land, from 1950) | finals | 0.1° | 275 × 310 | (finals: 1, 366, 20, 20) | through `finalThrough` |
  | `imerg_late` (IMERG Late, from June 2000) | daily | 0.1° | 275 × 310 | (1, 55, 62) | the days with a file (each on its own: a missing day is not held and blocks none after it), through `prelimThrough`, the newest; a file a day with its `version` (V07, V08) |
  | `imerg_final` (IMERG Final, from 1998) | finals | 0.1° | 275 × 310 | (finals: 1, 366, 20, 20) | the days with a file (each on its own), through `finalThrough`, the newest; a file a day, each with its `version` (V07, V08); no preliminary days |

  The 0.1° grid's `[0, 0]` is centred at 35.45° S, 10.05° E. The cell cache
  (`chirps_cell_year`, 252) keys a row by its product's global grid (row 0
  at 60° N, column 0 at 180° W): 2400 × 7200 cells at 0.05°, 1200 × 3600
  at 0.1°. A feed's cells are 0.05° CHIRPS cells; for a 0.1° product each
  maps to the 0.1° cell that contains it (`feeds/cellCache.ts`
  `productCell`: 0.05° cell (r, c) lies in 0.1° cell (⌊r/2⌋, ⌊c/2⌋)), and
  the series keeps the feed's weights cell by cell (`seriesFromCache`), so a
  0.1° cell weighs the sum of the weights of the feed's cells inside it.
  `feeds/fromMirror.ts` `fillProductCache` fills `era5l` or `imerg_late`
  for a cell list and window from the copy, from a running fetch of any
  CHIRPS feed (the cache's writers allow that for these two), with the same
  rules as a CHIRPS feed: a day the copy doesn't hold yet waits, no manifest
  writes nothing (the re-check's claims included), and stale days (a
  revision) are read again;
  `readProductSeries` is the weighted series from the cache, and
  `productVersions` each IMERG day's version (its `chirps_file` tag). The
  cache keeps both products' days as final: ERA5-Land's are, and IMERG Late
  has no final product to wait for (a new version of a day comes as a
  revision of the copy). A project uses them through `settings.gapRain`
  (engine ≥ 1.101.0, model.md §2.4b *Gap-filling product*): the fetch of
  the CHIRPS feed whose cells its runs read then fills them for those cells
  in the same job (`feeds/gapRainFill.ts`: ERA5-Land over the record's span
  in year windows, newest first, at most 12 read from the copy a fetch;
  IMERG Late's last 30 days), each in its own savepoint so an expected
  failure (the copy's format, the copy not answering, the cache refusing
  the values) never takes the feed's CHIRPS days with it: it is rolled back,
  logged by class and recorded on the feed (`last_meta.gapEra5l` /
  `gapImergLate`, 254_feed_gap_fill_outcome), which Data → Rain products
  side by side shows; any other error fails the job. The fill also stops in
  time: at most 60 s a fetch (`GAP_FILL_BUDGET_MS`) and 20 s before the
  job's deadline (the worker Lambda's 300 s timeout less 10 s), leaving
  older windows for the next fetch, so it can't time out the job and lose
  the CHIRPS days; and a run reads them from the cache
  over the same cells into its input (`runs/gapRainInput.ts`: `rain_era5l_mm`,
  one `rain_imerg_late_mm~<version>` per IMERG version), which its snapshot
  keeps, as the reference cell's CHIRPS. Their committed synthetic copy holds
  invented values over the 0.1° cells of the fixture grid, at its own dates
  (2024-01-01 to 2025-12-30 for `era5l`, one file per month request,
  2026-01-25 to 2026-02-08 for `imerg_late`), not
  re-dated to today as the CHIRPS products are.

- **The second forecast** (issue #604 D17, R4-C). The mirror-ingest
  Lambda's ECMWF runs (`ingest/ecmwf_forecast.py`, `{"product":"ecmwf","mode":"daily"}`,
  every 20 minutes 14:10–17:50 UTC, `infra/ecmwf.tf`) copy each 00 UTC ENS
  run's total precipitation from ECMWF's open data, Google Cloud's copy
  (`ecmwf-open-data`) first and AWS's (`ecmwf-forecasts`, eu-central-1)
  for a file Google's lacks or after it keeps throttling (issue #984): per step (24 … 360 h) the `.index`,
  then a range request per member for its `tp` field, one a second, resumed
  across runs from saved steps. Decoded with eccodes onto our 0.1° grid
  (each cell the mean of the four 0.1° points at its corners),
  de-accumulated into 15 UTC days (day 0 is the issue date, as for
  CHIRPS-GEFS), and stored as the ensemble mean and p10/p50/p90 in
  `ecmwf/<issue>` (dims stat, day, lat, lon), listed in `ecmwf/index.json`
  once whole; 7 issues kept, older ones archived as their mean for the
  quantile-mapping fit. An `ecmwf_ens` feed_fetch reads the mean at its
  cells in the job (`feeds/fromMirrorEcmwf.ts`), whatever `CHIRPS_SOURCE`
  says: there is no per-feed path to ECMWF, and the fetcher refuses one. It
  maps each day through `ecmwf/qm.json` (the operator's offline fit,
  `ingest/ecmwf_qm_fit.py`; a group fitted on area means before a per-cell
  one, issue #835) when that covers the place and season, else
  writes the model's own value with `last_meta.calibration` = `not yet
  calibrated`. Today's issue, else yesterday's; a copy with neither waits
  without a failure. The feeds fall due at 15:30 UTC
  (436_feed_slot_ecmwf_afternoon.sql; 14:00 in 253). Locally the committed copy holds one
  invented issue over a 4 × 4 block, read as today's anywhere in the region.
- **Reference evapotranspiration** (issue #604 R5-E): the same Python job
  copies AgERA5 v2.0's daily FAO-56 reference ET a month at a time through
  ERA5-Land's CDS submit-then-collect machinery (`ingest/agera5.py`,
  `agera5_et0`, finals layout, 0.1°, from 1979), and computes FAO-56 ET₀
  for the last 30 days from NASA POWER's daily weather (`ingest/nasapower.py`,
  `ingest/fao56.py`: six regional requests per 10° tile, one parameter each,
  the nearest POWER point to each 0.1° cell; `power_et0`, daily layout, a
  rolling 120 days). Neither enters the cell cache: an `agera5_et0`
  feed_fetch reads both in the job (`feeds/fromMirrorEt0.ts`, at most a year
  a window, one read per year chunk), AgERA5 where its copy holds the day,
  POWER after it, and writes `evap_et0_mm`, recording which product wrote
  each day (`time_series.feed_agera5_days` / `feed_power_days`, 292, for a
  run's credits); there is no per-feed path to the
  CDS or NASA, and the fetcher refuses one. A copy with neither product
  waits without a failure (as ECMWF's). The feeds fall due on the default
  daily rule (260_feed_source_agera5_et0.sql). Both jobs are off in
  production until `agera5_enabled` / `power_et0_enabled`
  ([deployment.md](./deployment.md)). Locally the committed copy holds a
  year of invented AgERA5 values and two months of POWER's over a 4 × 4
  block (`backend/scripts/et0-fixture.ts`), read shifted to today anywhere
  in the region, so a dev feed's newest days come from POWER as in
  production.
- **Revisions** reach the cache without a feed: the worker's mirror tick
  reads each manifest (`era5l` and `imerg_late` too) and applies a newer revision through
  `app_mirror_apply_revision` (above, *A revision of our copy*); the
  per-file HEAD re-check retires while the copy is the source.
- **Health.** A late copy is not the feed's fault, so it is not a failure:
  the worker's mirror tick records each product's `revision`,
  `finalThrough` and `prelimThrough` in `mirror_copy` (246) whenever its
  manifest changes, and the API reads them there (`feeds/rainCopy.ts`, in
  the list's own transaction), so the API never reaches the copy. Then
  `feeds/health.ts` `rainCopyStatus` calls a final product behind when its `finalThrough` is more than 75 days
  old (the lag alarm's threshold: CHC publishes a month's finals during the
  next month, so a healthy copy runs up to ~56 days behind), and the
  preliminary days behind past 7 days. A fetched CHIRPS feed whose part of
  the copy is behind shows **Copy behind** instead of OK or Stale (the
  portfolio and the project list read the same copy and count it apart,
  `feeds.copyBehind`, [api.md § Portfolio](./api.md#portfolio)), and the
  panel says how far the copy reaches ("Rain data copied to 31 Jul 2026
  (final) / 5 Oct 2026 (preliminary)"; [ui.md § Data feeds](./ui.md#data-feeds),
  [api.md § Data feeds](./api.md#data-feeds)). The operator learns it first
  from the `MirrorLagDays` alarms ([deployment.md § The data
  mirror](./deployment.md#the-data-mirror)). A product the tick hasn't
  recorded is behind; with no product recorded at all (a fresh database, or
  no worker running yet) the copy is *not checked yet*, which marks no feed
  and the panel says so. The API reads `CHIRPS_SOURCE` (the worker's value,
  from the same Terraform variable) only to know whether to report the
  copy: with `chc` nothing of this shows.
- **Locally** (`FEED_SOURCE=fixtures`, so `CHIRPS_SOURCE` defaults to
  `mirror`) feeds read the committed synthetic copy,
  `backend/fixtures/mirror/`, with no Python, S3 or network; it is fixed as
  the synthetic files stood on 2026-02-09, so its lags count to that day and
  the panel calls it the sample copy (`mirror_copy`'s `fixtures` rows, which
  the first worker tick records: `pnpm dev:full`, or one `pnpm dev:jobs:tick`). `pnpm dev:ingest:run` runs the Python
  job against synthetic NetCDF fixtures when you need it.

### DWS gauge records

The same rule for DWS (issue #604 R3-B, design D14): a DWS feed reads its
station's days from our own store, `gauge_record` (247,
[data-model.md § DWS gauge records](./data-model.md#dws-gauge-records-247_gauge_recordsql)),
**behind `DWS_SOURCE`**: `store` reads it, `live` keeps the per-feed request
to DWS's page through the fetcher. Unset follows `FEED_SOURCE` (`live` in
production, `store` in dev, CI and e2e); production says `live` until the
operator has loaded each station's record and the `dws-coverage` check
says it is covered
([deployment.md § DWS gauge records](./deployment.md#dws-gauge-records)).
The operator's load is `pnpm import:dws` locally and, in production,
`load-reference.yml` kind `dws` (the migrate Lambda, from the reference
bucket); both read and write through `feeds/gaugeRecordImport.ts`.

```
operator ── pnpm import:dws <DWS's reply> ──► gauge_record (source dws-request)
operator ── reference/dws/<file> + load-reference.yml (kind dws) ──► migrate Lambda ──► the same

EventBridge, daily 04:00 UTC ──► fetcher, {"mode":"dws-weekly"} (outside the VPC)
   reads   dws/stations.json            ◄── worker tick: app_dws_feed_stations()
   GET     HyData.aspx, each station due (re-read every 6 days), newest 2 years, 1 a second
   writes  dws/<station>.json, dws/status.json            (mirror bucket)
                                         ──► worker tick: app_gauge_record_load_web
                                              ──► gauge_record (source dws-web)

feed_fetch (DWS_SOURCE=store) ── gauge_record_current (best source per day) ──► the feed's series
```

- **Why the bucket carries the handover.** The fetcher has internet but no
  database; the worker has the database but no internet (§ System). Both
  already reach the mirror bucket, so the worker writes the station list
  there (its one write to the bucket, `dws/stations.json`, only with
  `DWS_WEEKLY=on`) and reads back what the fetcher wrote. No queue, and
  nothing to retire with the per-feed fetch requests (R3-C).
- **The weekly pass** (`backend/src/ingest/dws.ts`, the fetcher's
  `dws-weekly` mode) asks each station for the window a feed asks for (two
  years, `DWS_WINDOW_DAYS`) with the feed's own reader
  (`sources/dws.ts` `parseDwsRows`), keeping each listed row's quality
  code. It runs daily so the lag metric (`MirrorLagDays{Product=dws}`) is
  published every day, but a station is re-read only once its last good
  fetch is 6 days old, ordered by its last turn (good or failed, never
  tried first), so a long list spreads over days inside the fetcher's 120 s
  and a station that keeps failing goes behind the rest. A page past the
  store's bounds (a flow above 100 000 m³/s, a quality code not 1–8
  letters or digits) fails that station only, as any format failure does,
  and the status is written however the run ends. An HTTP 403, throttling or the ScriptServer
  page stops the run at once and is never retried: `dws/status.json` says
  the source is stale and why, the lag grows, and the alarm fires.
- **Reading the store** (`backend/src/feeds/fromGaugeRecord.ts`, from the
  `feed_fetch` job, whatever `FEED_FETCHER` says): the window as before
  (`fetchWindow`), the rows of `gauge_record_current`, and the live path's
  answer exactly (the listed days laid out from the first, the meta's
  days, gaps, rejected and quality counts), ingested in the job. Days no
  span covers yet wait, as with the CHIRPS copy: with nothing held from the
  window's first day on, or a day of the window before the earliest span
  or between two (nobody has asked DWS for it yet: a station only the
  weekly pass reads holds two years, so an older history waits on DWS's
  reply), the fetch records only that it looked (no failure, no backoff,
  the same window next time). Days a span covers with
  no row are DWS's "no data", as the page says it. A backfill window that
  ends before today stops at the store's newest day; the window reaching
  today reads to today, and the year of re-read picks up the next week's
  days.
- **Locally** (`FEED_SOURCE=fixtures`) a DWS feed's fetch first writes the
  window's days from the synthetic DWS page (`feeds/fixtures.ts`) into the
  store under origin `fixtures`, as the weekly pass would, then reads them:
  dev, CI and e2e DWS feeds show the values they always did, with nothing
  to seed. The worker's handover is off (`DWS_WEEKLY` unset). `pnpm
  import:dws backend/fixtures/dws/X0H001-reply.synthetic.txt --reference
  SYNTHETIC` loads the invented reply.

### Dam observations

What satellites saw of each traced dam (issue #604 Round 5): the wet area on
a date, per source, in our own store, `dam_observation` (261,
[data-model.md § Dam observations](./data-model.md#dam-observations-261_dam_observationsql)),
for the modelled-vs-observed dam area (R5-B). Two sources, both Digital
Earth Africa, CC BY 4.0 ([data-sources.md](./data-sources.md#deafrica-waterbodies-series)):
**Waterbodies**' per-waterbody series for a dam matched to one waterbody
(R5-A), and **WOfS** summed inside the dam's own outline for every traced
dam (R5-C). Off until `dam_observations_enabled` (Terraform) and
`DAM_OBSERVATIONS=on` (the worker); the Terraform plan refuses the first
without the second (`infra/dam_observations.tf`'s gate).

```
operator ── pnpm import:waterbodies / load-reference.yml ──► waterbody_reference (polygons)

worker tick (DAM_OBSERVATIONS=on, no user):
   match each traced dam polygon whose match is missing or stale   (match.ts)
      app_dam_outlines() ─► app_waterbody_candidates(box) ─► overlap in TS ─► app_dam_match_write
   put   dams/wanted.json   { waterbodies: uids of matched dams, outlines: EVERY dam + since }

EventBridge, hourly at :20 ──► fetcher, {"mode":"dams-weekly"} (outside the VPC)
   Waterbodies pass (waterbodies.ts, ≤ 30% of the run): each wanted uid due (7 days; a failed one 1 day), 1 a second:
      its wb_id from DE Africa's WFS once (≤ 50 uids a request), then the API's series since 60 days before the newest held
      writes dams/waterbodies/<uid>.json, dams/waterbodies-status.json
   WOfS pass (R5-C): each dam's newest scenes once a UTC day, the rest of the run its history backward
      writes dams/wofs/<featureId>.json, dams/wofs-status.json
   Sentinel-2 pass (#624, DAM_OBSERVATIONS_S2=on): the same, s2_l2a_c1 classified by us, back to 2019
      writes dams/s2/<featureId>.json, dams/s2-status.json
   Sentinel-1 pass (#624 step 5, DAM_OBSERVATIONS_S1=measure|on): the same, s1_rtc radar classified by us, back to 2019
      writes dams/s1/<featureId>.json, dams/s1-status.json, then dams/s1-agreement.json (log: dams_s1_agreement)
   each pass: DamPassCompleted{Source} + DamObservationAgeDays{Source} (EMF)

worker tick: each status, then each key due by its load mark (≤ 200 a tick, oldest lastGood first)
   ──► app_dam_observation_load ──► dam_observation (source waterbodies | wofs | s2 | s1)
   ──► app_dam_load_mark_write ──► dam_observation_load_mark (what was loaded, kept across restarts)
   s1 only with DAM_OBSERVATIONS_S1=on, for the dams dams/s1-agreement.json passes (start ≥ 85 %, stay ≥ 80 %);
   any other s1 key, or an s1 mark still shown that the status no longer lists
   ──► app_dam_s1_withhold (its rows removed) + a mark with targets S1_WITHHELD, no file read
```

- **Why hourly.** The fetcher's 120 s limit, less Waterbodies' share (up to
  30%), reads a year or two of one dam's WOfS scenes a run, so a daily run
  would take about a week per dam to reach 2013 (about a year for 50 dams);
  hourly it is about seven hours per dam (about two weeks for 50). The
  schedule is the backfill's pace, not the upstreams' load: each Waterbodies
  uid is still asked once a week (a uid that failed, once a day), each dam's
  newest WOfS scenes once a UTC day, and the pacing doesn't change. A run
  with nothing due asks DE Africa nothing and still publishes each source's
  heartbeat and recency, so the alarms always see it (the heartbeat's
  6-hour periods, the recency's daily ones).
- **Why the fetcher, in Node, for both sources (the compute decision).**
  The rule wants one scheduled job of ours per source, and the handover the
  DWS pass already uses fits both: the worker never reaches the public
  bucket or DE Africa's STAC (so the S3 interface endpoint's policy and the
  VPC's lack of internet stay as they are), and the fetcher, the one Lambda
  with internet, has no database. Waterbodies is a small CSV per waterbody
  from DE Africa's API, plus a WFS lookup of its id.
  WOfS is a GeoTIFF/COG per Landsat scene in UTM, 30 m, read through STAC
  search: a tiled DEFLATE TIFF the Node fetcher decodes with `node:zlib`
  (the CHIRPS reader's own TIFF code), reading only the tiles over a dam.
  The Python ingest Lambda (`ingest/`) was the alternative and loses on both
  counts: it would need GDAL/rasterio, or tifffile + imagecodecs + pyproj,
  in its image for WOfS, and it has no database access either, so it would
  hand over through the bucket all the same.
- **Matching a dam to a waterbody** (`backend/src/dams/observed/match.ts`).
  No PostGIS: the database narrows the candidates by bounding box, and the
  overlap is measured exactly in TypeScript (geo/geojson.ts
  `intersectionArea`, the upload checks' clip-and-sweep). With
  `damShare` = overlap ÷ dam and `waterbodyShare` = overlap ÷ waterbody, for
  the waterbody of the largest overlap: under 0.3 of the dam covered is
  **none** (Waterbodies doesn't hold it: under its 0.45 ha minimum, never
  seen wet, or traced elsewhere); at least 0.7 of the waterbody inside the
  dam, and the other waterbodies together holding less than 0.1 of the dam,
  is **matched** (its
  wet area is this dam's; the slack is the historical extent spilling past
  a traced outline at the inflow and the wall); anything else is **merged**
  (the waterbody also holds other water, or the dam is split over
  several). Only matched dams are asked for Waterbodies series; WOfS runs
  over every outline. A redrawn dam is matched again; a reload of the
  polygons matches every dam again.
- **The tick's bounds.** `app_dam_outlines` lists at most 5000 dams,
  oldest traced first (`created_at`, then `id`): past the cap the most
  recently traced wait, and the tick logs `dams_outline_cap`. It matches at
  most `MATCHES_PER_TICK` (200) stale dams a tick, in that order, with the
  dams whose match failed in this process after the rest (a failure is
  logged and counted, `matchFailed`), so one project's failing dams can't
  take every slot tick after tick (after a restart they get one tick's
  slots again, then go last). A dam the match can't compare doesn't fail:
  a box over 1° a side (`too_large`, past `app_waterbody_candidates`) or an
  overlap past the sweep's work cap (`too_complex`) is recorded `none`
  with that `reason`, leaves the stale list until the next reload of the
  polygons, and WOfS still observes it.
- **Loading, remembered in the database.** What the tick loaded is kept per
  source and key in `dam_observation_load_mark` (the status's `lastGood` it
  was checked against, the file's `fetchedAt`, and for a Waterbodies uid a
  digest of the matched dams and their `matched_at`), not in the worker's
  memory, so a restarted or cold worker repeats nothing. A key is due when
  its status `lastGood` is newer than its mark's, or (a uid) its matched
  dams changed: one matched, or rematched after a redraw or a reload,
  gets the series. A key not due costs no GET. A due key's file is read and
  loaded only when its `fetchedAt` is newer than the mark's or its dams
  changed; a 304 week moves `lastGood` but not the file, so it costs one
  GET and no load. At most `LOADS_PER_TICK` (200) files are read a tick,
  oldest `lastGood` first, keys whose last attempt failed after the rest
  (`failed_at`); the rest wait (`deferred` in the tick's log). Each is one
  GET inside the VPC and one load of up to a few thousand rows, a fraction
  of a second, so 200 is well under a minute of the worker's 300 s, which
  the queued jobs share; a cold start with both status files full (up to
  ~10 000 keys) takes about 50 ticks (four hours at one tick every 5
  minutes) instead of one invocation that times out.
- **Rows kept from a Waterbodies series**: the wet area (`area_wet_m2`) and
  the share seen clearly (`percent_observed` − `percent_invalid`: the API's
  observed is the part of the waterbody the scene covered, invalid the part
  of it under cloud, both shares of the historical extent; so this is
  `percent_wet` + `percent_dry`, and with a whole scene 100 −
  `percent_invalid`, as v0.0.2's 100 − `pc_invalid` was), per date; a date
  nothing was seen on is dropped (stored as 0 m² it would read as an empty
  dam), and a partly seen one keeps its share so the reader picks the
  threshold. The wet area counts only the part seen.
- **The Waterbodies source** is DE Africa's Waterbodies API (v0.0.3),
  which they named the supported way to the series (2026-10-30; the
  v0.0.2 CSVs on S3 the pass read before end in 2023-09) and keep current
  within about a week. The API is keyed by an integer `wb_id`; the pass
  asks DE Africa's GeoServer WFS for a uid's `wb_id` once and keeps it in
  `dams/waterbodies-status.json` (`perKey.wbId`), rather than storing it in
  `waterbody_reference` at load: only the fetcher, which has the internet,
  needs it, and so no migration, no reload of the polygons and no change
  to the wanted list. A uid without one is due at once (so every uid a
  v0.0.2 CSV gave a file is re-read on the first run); a 404 from the API
  drops the id, so a changed one is looked up again. The API sends no
  `ETag`, so instead of a conditional GET each weekly ask is incremental:
  from 60 days before the newest date held (`OVERLAP_DAYS`), merged into
  the file (adding and revising dates, never dropping one, so an empty
  answer can't erase history); the whole series is asked on the first fetch, when the file is
  another id's, and every 91 days (`FULL_REFRESH_DAYS`, `perKey.fullAt`).
  A week with nothing new writes no file, so the worker loads nothing.
  Heartbeat and recency are both alarmed (the recency's missing data not
  breaching: no matched dam, no metric).
- **Politeness**: the feeds' User-Agent and host allowlist
  (`FEED_HOSTS`, feeds/http.ts), one request a second, Waterbodies'
  incremental asks (above), `Retry-After` honoured, and a 403 or
  throttling stops the pass (the other source's pass still runs; the invocation fails at the end,
  never retried) and **pauses that source** (below).
- **A refusal pauses the source** (issue #604's rule: a 403 stops the run
  and alerts, never a retry). Once a pass stopped `refused` (403) or
  `throttled` (429/503), that source alone (Waterbodies or WOfS) is left
  alone for 24 hours from the stopped run's `ranAt` in its status file, or
  for the `Retry-After` the source gave (`retryAfterSeconds` in the status)
  when that is longer (`handover.ts` `pausedUntil`, `REFUSED_PAUSE_HOURS`).
  While paused, its pass asks nothing, writes nothing (so the stopped
  status, and with it the pause, stand), logs `stopped: paused` with
  `pausedUntil`, and publishes **no heartbeat**: the heartbeat alarm (no
  `DamPassCompleted` for 18 hours, three 6-hour periods) is the alert,
  inside the pause. Daily periods couldn't see a 24-hour pause, since each
  UTC day it spans has heartbeats before or after it. The first run after
  the pause asks again; a source that refuses again pauses again.
- **Locally** (`FEED_SOURCE=fixtures`) the pass reads the committed
  synthetic fixture (the polygons' `wb_id` for the WFS,
  `backend/fixtures/waterbodies/series/<wb_id>.csv` for the API), so dev, CI and
  e2e need no network. `pnpm dev:dams:run` runs tick → pass → tick once
  through a scratch directory ([run-locally.md § Dam observations](./run-locally.md#dam-observations)).
- **WOfS, summed inside our own outlines** (R5-C,
  `backend/src/dams/observed/wofs/`). The source for every traced dam: DE Africa's
  `wofs_ls` collection, one item per Landsat path/row scene, each a COG of
  WOfS's per-pixel bit flags. The pass (`pass.ts`) takes the dams in turn
  (never tried first, then the oldest turn) and, per dam, searches STAC
  (`stac.ts`, `explorer.digitalearth.africa/stac/search`, the outline's
  lon/lat box snapped outward to a 0.05° grid so the search never carries
  a dam's exact position (a scene over the snapped box that misses the
  outline has no pixel inside it and adds no row), a year a search, 100 items a page, following `next` only to
  the same search) from where it left off, then reads each scene's header
  and only the tiles under the outline (`cog.ts`) and sums them (`sum.ts`).
  - **The scenes** (checked on a live 2026-09 Landsat 8 scene, 2026-10-27):
    classic little-endian TIFF in GDAL's COG layout, one uint8 band, 512 ×
    512 tiles, DEFLATE with the horizontal predictor, `GDAL_NODATA` 1,
    30 m, GeoKeys for WGS 84 / UTM (EPSG 326xx; DE Africa writes the
    southern hemisphere in the **north** zone codes, so northings are
    negative).
  - **The COG reader** (`backend/src/raster/cog.ts`, shared with the coming
    WaPOR actual ET pass, #623, and the Sentinel-1/2 passes, #624) reads
    classic TIFF and BigTIFF of either byte order; tiles; one band of
    uint8, int16, uint16 or float32 (PlanarConfiguration 1, or 2, which is
    the same bytes for one band and what WaPOR and Sentinel-1 write); no compression, DEFLATE or LZW (the
    CHIRPS reader's decoder, `feeds/sources/tiff.ts`); predictor 1, 2 on
    integers, or 3 (floating point) on float32; WGS 84 / UTM (EPSG
    326xx / 327xx, metres) or geographic WGS 84 (EPSG:4326, degrees);
    PixelIsPoint; `GDAL_NODATA` as a value of the sample type (NaN for a
    float `nan`), and an empty sparse tile as no-data. It refuses anything
    else with a reason: strips, other sample types or bands, another CRS
    or units, a rotation matrix, old-style LZW, implausible sizes; a tile
    never decompresses past its size. Each caller says what it accepts
    (`CogAccept`): the WOfS pass reads uint8 on UTM only (`WOFS_ACCEPT`,
    `sum.ts`), and a GDAL scale/offset is refused unless the caller reads
    it (WaPOR's int16 × 0.1). It reads the header (16 KB), then for a
    window only the slice of the TileOffsets / TileByteCounts tables from
    its first tile to its last (a WaPOR dekad's tables are ~2.8 MB; WOfS's
    sit inside the header read), then the tiles, neighbours as one range.
    `bboxWindow` gives a geographic scene's pixels under a lon/lat box. No
    dependency (`geotiff` would bring a decoder zoo; the CHIRPS reader
    refuses tiles on purpose and stays so). `cog.test.ts` round-trips every
    form through `cogWrite.ts`, which also writes the fixtures. Checked
    against real headers on 2026-10-29 (one WaPOR dekad, one Sentinel-1 VV
    and MASK, one Sentinel-2 B03, B11 and SCL; headers and IFDs by range
    request, a small window of each decoded in memory, nothing kept):
    `raster/cogLayouts.ts` records each one's tags, and the fixtures and
    `cogLayouts.test.ts` write synthetic files in those layouts (GDAL's
    structural metadata before the IFD, tile trailers, overview IFDs, the
    citations in GeoAsciiParams) and read them through the production
    `CogAccept`s. The check found the one refusal the round-trip tests
    couldn't: PlanarConfiguration 2, which every WaPOR and Sentinel-1 file
    has, was refused until then.
  - **Projection** (`raster/utm.ts`): WGS 84 → UTM by Krüger's series to n⁶
    (Karney 2011), checked against PROJ to a millimetre, with the point
    scale factor k. No dependency: proj4js would carry a CRS database for
    one projection.
  - **Summing**: a pixel counts when its centre is inside the outline
    (`raster/mask.ts`; projected vertex by vertex on a UTM grid, scaled
    from degrees on a geographic one, scanline crossings, even-odd per polygon
    so holes are out, polygons of a MultiPolygon unioned). Exactly 128 is
    clear wet, exactly 0 clear dry, anything else (cloud, shadow, no data,
    water under a flag) not clear; a pixel inside the outline but off the
    scene isn't either. `wet_area_m2` = wet pixels × 900 m² ÷ k² (the grid
    stretches ground by k; ~0.2 % at a zone's edge), `pct_observed` = clear
    ÷ inside × 100. An outline no pixel centre falls in (smaller than a
    pixel, or a sliver) gives no row, and so does a scene whose footprint
    missed the dam (every inside pixel no-data); a scene that saw it under
    cloud gives a 0 % row. On a geographic grid the mask takes a pixel's
    ground area from the WGS 84 ellipsoid (M·N·cos φ·Δφ·Δλ) at the
    outline's box centre, for the passes that will read one.
  - **Two scenes on one date** (neighbouring Landsat rows, MGRS tiles or
    Sentinel-1's 1° tiles): one row (`wofs/merge.ts`, shared by all three
    passes). The base is the scene that saw most of the dam clearly, then
    the one covering most of it, then the lower item id; the row is keyed
    by its item. Each pixel of the dam the base has NO data for (off its
    tile or footprint) is filled from the next-best scene of that date that
    has: pixel for pixel when the two grids are one lattice (the same CRS
    and pixel size, origins whole pixels apart: 1° s1_rtc tiles, MGRS tiles
    of one UTM zone, Landsat rows of one path), and by nearest neighbour
    when they're two UTM grids that don't line up (a dam across a zone line,
    as 24° E between zones 34 and 35, seen by a scene gridded in each zone).
    Nearest neighbour takes the base pixel's centre to the ground and into
    the other zone (`raster/utm.ts`, Krüger's series both ways, no
    dependency) and copies the class of the pixel it lands in: the classes
    (wet, dry, not clear, off the scene) are categorical, so they're never
    averaged into mixes no scene saw. Where that pixel is outside the other
    view's own outline mask (the grids cut the outline's edge differently),
    its nearest outline pixel within one pixel stands in. The base's own
    lattice fills first (exact), then other zones, each in the same order;
    counts stay in the base's pixels at the base's ground area, so the join
    loses at most a pixel a row along a seam where two footprints just
    meet (a synthetic dam split 50/50 across 24° E comes out ≥ 98 %
    observed, its wet area within 1 % of one whole view's, `merge.test.ts`).
    So a dam across a tile edge or a zone line is seen whole, not as the
    larger half (under the 90 % a clear view needs). A pixel the base saw,
    clearly or under cloud, is never replaced: two looks at one pixel
    (Sentinel-1's ascending and descending passes) aren't mixed. Only UTM
    views join across lattices: each pass joins its own source's views, and
    Sentinel-1's (EPSG:4326, one pixel size) are all one lattice, so a
    geographic view never meets a UTM one; views on any other two lattices
    aren't joined, the better one is kept. The scenes that filled a row
    stay in the file's `upstream` list beside the row's own.
  - **Newest first, then history.** `dams/wofs-state.json` (the pass's
    own, never read by the worker) keeps per dam the SHA-256 of its
    outline and the span read so far, `[backfilledFrom, scannedThrough]`.
    A run first takes every due dam forward to today (a new dam starts 45
    days back; a dam is due once a UTC day, `REFRESH_DAYS`, so most hourly
    runs have none), then, with the time left, reads older history backward a
    year a search, newest date first, down to 2013 (the Landsat 8 era,
    `WOFS_BACKFILL_FROM`). So every dam is current before any time goes on
    the past, and the recency alarm doesn't fire through a first backfill
    (about 90 scenes a year over a dam, 2–3 requests each: several runs).
    Either way the cursor follows each date, so a run stopped at the
    Lambda's deadline loses nothing. A dam whose newest scenes were checked
    today (`checkedOn` in the state: a forward turn that ended, well or on a
    failure) waits for the next UTC day; one the deadline cut short goes on
    in the next run. A caught-up dam searches its last 45 days again each
    day, for scenes DE Africa publishes late, but reads only the new ones:
    a STAC item id is one processing of one scene and never changes, so a
    scene whose id the file's `upstream` already holds, or the state's
    `tailItems` (every scene the tail's turns read, kept 45 days, including
    one that lost to an overlapping scene or didn't see the dam), keeps its
    row and costs no request. A late scene on a date that has a row is
    compared with that date's other scenes again, so the better view still
    wins (a row is written again only if it changed). A
    redrawn outline (its hash changed) starts again, its file rewritten
    empty at once so the old outline's rows can't be loaded again (249's
    trigger deletes them from the store, and the loader refuses a file
    fetched before the redraw). The file keeps every row read, never cut
    back (the newest reach the worker first, so its `since` says nothing of
    the history still to load); each row names its STAC item, and
    `upstream` each item's URL and ETag.
  - **Politeness**: STAC at most one request a second, the bucket at most
    five (two or three small ranges a scene), one in flight; a 403 or
    throttling from either stops the pass (the status says stopped and
    why, the invocation fails) and pauses WOfS for 24 hours or a longer
    `Retry-After` (above). A scene that can't be read is skipped and
    counted (`sceneFailed` in the log); a failed search or a timeout ends
    that dam's turn and the next goes on.
  - **Locally** (`FEED_SOURCE=fixtures`) STAC and the scenes are answered
    by `wofs/fixtures.ts` from `backend/fixtures/feeds/wofs-sample.json`:
    invented overlapping scenes in every UTM zone, two paths, a seasonal
    water field and cloud on some dates, written as real tiled DEFLATE
    COGs, so the production reader runs offline.
- **Reading them back** (`dams/observed/compare.ts`, issue #624). The
  store keeps every source's row for a day; the reader picks one. Of the
  sources that saw the whole unit at least 90 % clear that day, the sharpest
  wins (`SOURCE_PRECEDENCE`: Sentinel-2, then WOfS, then Waterbodies, then
  Sentinel-1 radar) and the rest are `other-source`. Radar is compared but
  never sets a flag ([model.md § 2.10l](./model.md#210l-modelled-vs-observed-dam-area-app-issue-604-r5-b)).
  The panel and the farm card carry Copernicus's credit for the years of any
  Sentinel views they show (`upstream.ts` `sentinelCredit`), beside DE
  Africa's.

- **Sentinel-2, classified inside our own outlines** (issue #624 step 4,
  `backend/src/dams/observed/sentinel/`). DE Africa publishes no Sentinel
  water mask, so its Sentinel-2 L2A Collection 1 scenes (`s2_l2a_c1`, 10 m,
  every few days) are classified here. It is the WOfS pass with its own
  parts (`wofs/pass.ts` `runScenePass` takes a `ScenePassSource`:
  `sentinel/pass.ts` `S2_PASS`), so everything above about the turns, the
  state (`dams/s2-state.json`), the re-scanned tail, a redrawn outline, a
  refusal's pause and the file holds for it as written. Its own parts:
  - **The search**: `collections=s2_l2a_c1` on the same explorer, items
    checked by `sentinel/s2.ts` `s2Item` (the `green` B03, `swir16` B11,
    `nir` B08 and `scl` assets, each only under `sentinel-2-c1-l2a/` in
    `deafrica-sentinel-2-l2a-c1`, `stac.ts` `assetUrl`; an item with
    neither B11 nor B08 is refused), with each band's DN offset from its
    `raster:bands` (−1000 for Collection 1, checked 2026-10-29).
  - **The bands**: uint16 COGs in UTM (EPSG 327xx, the south codes, unlike
    WOfS); B03 and B08 at 10 m (1024-pixel tiles), B11 and SCL at 20 m
    (512) on the same origin, DEFLATE with the horizontal predictor, no
    data 0. Each reflectance file carries its own GDAL scale and offset,
    1e-4 and −0.1 (checked 2026-10-29), which is the item's −1000 DN
    offset at 1e-4 a DN, and the pass uses the file's (the item's offset
    only for a file without one); SCL carries none. The
    mask is made on B03's grid; B11 and SCL are read over the window of
    their own grids under it (`windowOn`) and each 10 m pixel takes the
    20 m pixel its centre falls in; B08 is read only when a clear inside
    pixel has no B11. So a scene is three COG headers and three small
    windows (four with B08).
  - **The classification** (MNDWI > 0, NDWI > 0 where B11 is missing, SCL 0,
    1, 3, 8, 9, 10 not clear): [model.md §2.10l](./model.md#210l-modelled-vs-observed-dam-area-app-issue-604-r5-b).
    `wet_area_m2` = wet pixels × 100 m² ÷ k², `pct_observed` as WOfS's.
  - **History** to 2019 (`S2_BACKFILL_FROM`, Collection 1 consistent from
    there), newest first. A dam's `since` is the wanted list's `sinceBy.s2`
    (the day after its newest `s2` row, `app_dam_outlines`' `s2_newest`,
    279), never WOfS's.
  - **Politeness**: one request a second to each host (the explorer, and
    the bucket, `S2_SCENE_INTERVAL_MS`), one in flight. The fetcher hands
    the WOfS pass's STAC pacer on to the Sentinel-2 pass, so the explorer
    sees one a second across both. A 403 or throttling stops the pass and
    pauses `s2` alone.
  - **Budget**: with it on, a run gives Waterbodies up to 30 %, WOfS up to
    65 % (`WOFS_BUDGET_SHARE_WITH_S2`) and Sentinel-2 the rest (up to 85 %,
    `S2_BUDGET_SHARE_WITH_S1`, when Sentinel-1 follows; `lambda-fetcher.ts`
    `scenePassShares`); a pass that finishes early leaves its time to the next.
  - **Off by default**, behind `DAM_OBSERVATIONS_S2` on the fetcher as well
    as the dam observations themselves (Terraform `dam_s2_enabled`, only
    with `dam_observations_enabled`), with its own heartbeat and recency
    alarms (`Source = s2`, breaching on missing data). The worker loads
    `s2` and `s1` files by the same path as WOfS's; the panel and the farm
    card show them (#624 step 6, above).
  - **Locally** `sentinel/fixtures.ts` answers the search and the bands
    from `backend/fixtures/feeds/s2-sample.json`: WOfS's invented water
    field seen at 10 m, overlapping tiles, a band of cloud with its shadow
    every third day, overcast days, and days whose item lists no B11 (the
    NDWI fallback). `pnpm dev:dams:run` runs it with
    `DAM_OBSERVATIONS_S2=on`.

- **Sentinel-1 radar, the secondary source** (issue #624 step 5,
  `sentinel/s1.ts`, `sentinel/pass.ts` `S1_PASS`). The same scene pass
  after Sentinel-2's, on DE Africa's radiometrically terrain-corrected
  radar (`s1_rtc`), which sees through cloud. Its own parts:
  - **The search**: `collections=s1_rtc`, items checked by `s1Item` (the
    `vv` and `mask` assets, each only under `s1_rtc/` in
    `deafrica-sentinel-1`; VH is never read).
  - **The bands**: VV, float32 gamma0 in linear power with NaN for no
    data, and the RTC `mask` (uint8: 0 no data, 1 valid, 2 shadow or
    layover), both on one 0.0002° geographic grid (EPSG:4326) in 1° tiles
    (checked against a live item's metadata 2026-10-29, then against the
    VV and MASK headers the same day: 5000 × 5000, 256-pixel tiles,
    DEFLATE with the float predictor (MASK the horizontal one),
    `GDAL_NODATA` `nan` and `0`, no scale; a decoded window's VV was 0.006
    to 0.41, linear power, not dB). The outline's
    mask is made on that grid (`raster/mask.ts`, the ellipsoid's cell area,
    about 420 m² at 32° S), and a mask band on any other grid is refused.
    Two COG headers and two small windows a scene.
  - **The classification** (VV < −18 dB, applied as VV < 10^−1.8 in linear
    power; mask 2, or a valid pixel without backscatter, not clear; mask 0
    not covered): [model.md §2.10l](./model.md#210l-modelled-vs-observed-dam-area-app-issue-604-r5-b).
  - **History** to 2019 (`S1_BACKFILL_FROM`, Sentinel-2's start: older
    radar can't be checked against it), from `sinceBy.s1`; one request a
    second to each host (`S1_SCENE_INTERVAL_MS`), the explorer's pacer
    shared with WOfS and Sentinel-2; its own pause.
  - **The S1/S2 agreement** (`sentinel/agreement.ts`): after the pass, the
    fetcher pairs each clear radar view (≥ 90 % of the outline) with the
    clear Sentinel-2 view of the same dam on the same day, else a day
    either side, and counts the pairs whose wet areas are within 0.1 of
    the outline's own area. Per dam in `dams/s1-agreement.json`
    (recomputed for the dams either Sentinel pass wrote, and up to 200
    others a run that have no entry yet), summed into one log line,
    `dams_s1_agreement` (dams, pairs, within, the pooled rate and whether
    it passes issue #624's bar of 85 %; counts only).
  - **Three stages**, `DAM_OBSERVATIONS_S1` on the fetcher and the worker
    alike (`handover.ts damS1Mode`; Terraform `dam_s1_mode`, only with
    `dam_observations_enabled`; issue #624 open question 3): `off` (the
    default) no pass; `measure` the pass, its heartbeat and recency alarms
    (`Source = s1`) and the agreement report, but **the worker loads no
    `s1` row**, so radar is measured without being shown; `on` the same,
    and the worker loads `s1` **only for the dams whose own agreement
    passes** (`sentinel/agreement.ts s1Shows`: at least 10 pairs and
    85 % within). A dam with fewer pairs can't be judged, so its radar
    isn't loaded: the threshold is fixed, not tuned per dam, and an
    unchecked dam (small, windy, shallow) is where it reads wrong.
  - **Hysteresis.** A dam's radar starts being shown at 85 % and, once
    shown, stays until its rate falls **below 80 %**
    (`S1_AGREEMENT.keepBar`), so a dam hovering at the bar isn't withheld
    and reloaded tick after tick. Five points: the rate is over every pair
    the dam has, so from 20 pairs one new pair moves it by at most five
    points, and falling out takes a run of disagreeing days, not one windy
    pass; at 80 % four radar days in five still sit within 0.1 F of
    Sentinel-2. Under 10 pairs is never shown. The previous state is the
    dam's own `s1` load mark (targets `''` with a `last_good`: its last
    successful decision loaded it), so it needs no file or table of its
    own and survives a restart; a stage change to `measure` or `off`
    withholds every dam, so turning `on` again starts each at 85 %.
  - **Withheld radar** (the dams tick, `tick.ts` step 4): a dam's `s1` key
    that may not be loaded is withheld instead of read: its rows are
    removed (`app_dam_s1_withhold`, 283; none on a first look) and its load
    mark's `targets` set to `S1_WITHHELD` (`''` when loaded). A dam moving
    between the two (it starts or stops passing, or the stage changes)
    makes the key due again, so a dam that stops passing loses its radar on
    the next tick, without a new fetch, and one that passes again is
    reloaded from its file. Withholding reads no file (its own cap of 200 a
    tick). Besides the keys `dams/s1-status.json` lists, every `s1` mark
    still shown is checked, so radar loaded before is withheld in
    `measure`, `off` or for a dam that stops passing even when the status
    file is gone or no longer lists the dam (a shown dam the status
    doesn't list that may still be shown keeps its rows: there is no file
    to reload). No report in `on` (before any measurement) means no dam passes;
    a report that can't be read leaves radar alone that tick (logged
    `dams_tick_failed`, step `s1_agreement`).
  - **Locally** `sentinel/s1Fixtures.ts` answers the search and both bands
    from `backend/fixtures/feeds/s1-sample.json`: WOfS's invented water
    field on the geographic grid, two passes every six days, a strip of
    shadow every 0.1° of longitude, and a windy day every tenth whose open
    water reads dry. `pnpm dev:dams:run` runs it with
    `DAM_OBSERVATIONS_S1=measure` or `on` and prints the agreement (and,
    after its last tick, how many dams' radar was withheld).

### Observed actual ET: the comparison

Satellite actual ET per unit and dekad (`et_observation`, 277, issue #623)
is read back only as a check on the run, never as an input: the unit
drawer asks `GET /projects/:id/nodes/:nodeId/et-observed`
(`backend/src/water-use/observed/routes.ts`), which reads the unit's rows
and the newest run's columns for it (`gross_demand`, `effective_rain`,
`crop_requirement`, `demand`, `supplied` and its demand objects') under the
caller's RLS (`read.ts`) and hands both to a pure comparison (`compare.ts`,
[model.md § 2.10o](./model.md#210o-observed-actual-et-against-the-modelled-irrigation-use-app-issue-623)).
No engine change and no stored result: the comparison is worked out on each
request from what is stored, as the dam check is
(`dams/observed/compare.ts`).

```
worker (no user) ──► app_et_observation_load ──► et_observation (277)
unit drawer ──► GET …/nodes/:nodeId/et-observed ──► withUser:
   et_observation (RLS)  +  model_run / run_series (the newest run, the unit's columns)
   ──► compareEt (pure) ──► dekads, half water years, summary, credit
```

### Observed actual ET

FAO WaPOR v3's dekadal actual evapotranspiration (ETa) averaged over each
unit's farm parcels (issue #623 step 4), in our own store, `et_observation`
(277, [data-model.md § Observed actual ET](./data-model.md#observed-actual-et-276_et_observationsql)):
the independent check on a unit's modelled irrigation use (the comparison
is #623 step 5). The dam observations' pattern, end to end. Off until
`et_observations_enabled` (Terraform) and `ET_OBSERVATIONS=on` (the worker);
the plan refuses the first without the second (`infra/et_observations.tf`'s
gate), and WaPOR stays off in production until FAO's reply on its licence is
recorded on #618 (step 8a; [data-sources.md § wapor-aeti](./data-sources.md#wapor-aeti)).

```
worker tick (ET_OBSERVATIONS=on, no user; water-use/observed/tick.ts):
   app_et_units('wapor')      every unit with farm parcels: its polygons, when they last changed (281)
   app_et_cropland(box)       the default land cover's cropland cells under each unit (281; kept per unit an hour)
   put   et/wanted.json       { units: [{ unitKey (node id), parcels (one MultiPolygon), changedAt, cropland? }] }

EventBridge, hourly at :50 ──► fetcher, {"mode":"et-dekadal"} (outside the VPC; water-use/observed/pass.ts)
   per dekad, newest first back to 2018: the file's header once, then per unit due
      the slice of its tile tables and the tiles under the unit's parcels' box (raster/cog.ts), 1 request a second
   writes et/wapor/<unitKey>.json, et/wapor-state.json, et/wapor-status.json
   EtPassCompleted{Source=wapor} + EtObservationAgeDays{Source=wapor} (EMF)

worker tick: the status, then each unit due by its load mark (≤ 200 a tick, oldest lastGood first)
   ──► app_et_observation_load ──► et_observation (source wapor)
   ──► app_et_load_mark_write  ──► et_observation_load_mark
```

- **Why the fetcher, in Node** (the compute decision, as for WOfS). A
  WaPOR dekad is one ~2.1 GB BigTIFF COG on EPSG:4326 at 1/1024°, int16 ×
  0.1 mm/day (GDAL's band scale), nodata −9999, LZW without a predictor,
  512-pixel tiles, the global grid 180° W–180° E and 60° N–60° S
  (368 640 × 122 880, ten overviews; FAO's 2025-09-D1 header, read
  2026-10-29, `raster/cogLayouts.ts`): the
  shared reader (`backend/src/raster/cog.ts`, `WAPOR_ACCEPT` in
  `water-use/observed/wapor.ts`: int16, geographic, the scale read and
  required to be 0.1 with no offset) reads the header, then only the slice
  of the ~2.8 MB tile tables for a unit's tile rows, then its tiles. No
  Python, no GDAL. The worker never reaches FAO's bucket; the fetcher has no
  database.
- **What the worker hands over.** Ids and geometry only: a unit's key is its
  node id, its parcels one MultiPolygon, its land cover a list of
  `[row, col, share]` cells (the default dataset's, real before synthetic,
  as the proposals choose; at most 40 000 cells and a 1° box, else none;
  none, without a lookup, for parcels with no vertex).
  No name, project or person crosses the bucket. The worker reads the
  parcels and the cells through `SECURITY DEFINER` functions (281), since it
  runs with no user and both tables' policies need one. The list is written
  only once every unit's cells are known (at most 500 lookups a tick, kept an
  hour per unit), so a cold worker never hands over a partial list; a unit
  whose parcels pass 200 000 vertices or 1000 polygons is left out
  (`tooLarge`, logged as a count).
- **A unit's mean** (`wapor.ts`): the pixels whose centres fall inside the
  parcels (`raster/mask.ts`, a pixel two parcels share counted once), each
  weighted by the cropland share of the land-cover cell its centre is in
  (`mask: 'cropland'`, the parcels ∩ cropland, assuming the cropland spread
  evenly in each cell, as the planted-area proposals assume), or by 1 where
  no land cover is loaded or it maps no cropland under the parcels
  (`mask: 'parcel'`, the whole parcels, labelled). `area_m2` is the summed
  weights × the pixel's ground area on the ellipsoid; `valid_share` the
  weight of pixels that aren't nodata and read 0–50 mm/day, over all;
  `eta_mm_day` the weighted mean over those (0, meaning nothing, when the
  valid share is 0). A unit no pixel centre falls in, or too large for one
  window, is noted unobservable (`no_pixels`, `too_large`) and not read
  again until its parcels change.
- **The pass** (`pass.ts`). The dekads go newest first, from the last one
  that has ended back to 2018, so every unit is current before time goes on
  history; a first backfill (~300 dekads, about four requests a unit a
  dekad) runs over a few hours of hourly runs, each going on below where the
  last stopped, since a dekad every unit holds costs nothing. A unit is read
  for a dekad when its file has no row for it, or its row came from another
  version of the file. A 404 for a dekad that ended in the last 30 days isn't
  published yet (asked next run); an older one is noted missing.
  - **Rewrites** (FAO rewrote 2025's files in 2026-05): each file's ETag is
    kept in `et/wapor-state.json` and checked again 30 days after it was
    read (`RECHECK_DAYS`), by a conditional GET of the header (Range with
    If-None-Match; feeds/http.ts `rangeConditional`): a 304 costs one
    request; a new ETag re-reads every unit's row of that dekad, and the
    loader revises them (`revision` + 1). Every read of one file must carry
    the header's ETag: a response with another (rewritten mid-read) abandons
    that dekad for the run, nothing kept from it.
  - **A unit whose parcels or cropland changed** (its hash in the state
    differs) starts again from scratch. One whose list changed only in
    `generatedAt` (its parcels changed back to the same shape) has its file
    rewritten with the new `parcelsAt` and no request: the loader takes
    `parcelsAt` as the fetch time and refuses a file made from parcels older
    than their last change (277's trigger dropped the unit's rows and
    cleared its marks at that change).
  - **Politeness**: one request a second, one in flight, the live client's
    host and path allowlist; a 403 or throttling stops the pass (the status
    says stopped and why, the invocation fails), and the pass then asks
    nothing for 24 hours or a longer `Retry-After`, publishing no heartbeat,
    so the heartbeat alarm is the alert (the dams' `pausedUntil`). A timeout
    ends that unit's read of that dekad (counted with a code, `failedCodes`
    in the log); the next run tries again.
  - **A refused file** (the reader's `FeedFormatError`: a header it can't
    read, a band scale other than 0.1, a tile under a unit it can't decode)
    is counted the same way and marked in `et/wapor-state.json` with the
    file's ETag: the whole file (`refused`) or the units refused
    (`refusedUnits`). It isn't asked for again until the 30-day re-check,
    whose conditional GET keeps the mark on a 304; a new ETag clears it and
    reads the units again. A unit whose parcels change leaves the mark. While
    a mark stands the unit's status keeps `error: 'format'`, and the log
    counts the reads held back (`refusedHeld`).
  - **Locally** (`FEED_SOURCE=fixtures`) the files come from
    `water-use/observed/fixtures.ts` and `backend/fixtures/feeds/wapor-sample.json`:
    a grid laid out like FAO's (its tile tables as long as a continental
    grid's) with data only in the tiles under the seeded examples' synthetic
    catchments, half a year of dekads, a seasonal ETa field and cloud on
    some dekads, written by `raster/cogWrite.ts` (`tileValues`, so the empty
    tiles cost nothing), so the production reader runs offline.
    `pnpm dev:et:run` runs it end to end ([run-locally.md § Observed actual ET](./run-locally.md#observed-actual-et)).
- **SSEBop** (#623 step 6, planned): FEWS NET's SSEBop v6.1 is a ~93 MB
  zip per dekad holding a deflated tiled GeoTIFF, so it can't be range-read
  like WaPOR. When it is built (FAO declining, or a second opinion wanted)
  it is a bounded whole-file pass in its own fetcher mode: one file a run,
  streamed and inflated as it arrives, the header and tables through
  `raster/cog.ts` and only the tiles under the wanted units kept, writing
  `et/ssebop/<unitKey>.json` for the same tick and `et_observation`
  (`source` `ssebop`). The decision, the file's layout and the cost:
  [data-sources.md § ssebop-eta](./data-sources.md#ssebop-eta).
- **The tick** loads a unit's file when its status `lastGood` is newer than
  its load mark's and its `fetchedAt` newer than the mark's: a restarted
  worker repeats nothing. A refused file (`refused`, its parcels changed
  since) is marked and waits for the pass's rewrite.

## Server-side reports

The printable report ([ui.md § Report](./ui.md#report)) rendered to a PDF on
the server, so it can be emailed or sent on a schedule without anyone opening
a browser (roadmap WP-2.15 Phase B, issue #26; `backend/src/reports/`,
`023_reports.sql`, the `report_render` job). There is **one implementation of
the report**: the job opens the same SvelteKit route a person prints from, in
headless Chromium (playwright-core), and never re-draws a chart.

```mermaid
sequenceDiagram
  participant U as Member (browser)
  participant API
  participant DB as Postgres (RLS)
  participant W as Worker (report_render)
  participant C as Headless Chromium
  participant S as S3 / MinIO
  U->>API: POST /projects/:id/reports { runId?, against?, email? }
  API->>DB: report row + report_render job (as U)
  W->>DB: claim; as U: render token (committed at once)
  W->>C: launch (hard timeout, closed in finally)
  C->>API: POST /auth/render-session { token }
  API->>DB: consume token (single use, 5 min)
  API-->>C: render session: this project and run only
  C->>API: GET the report route's reads (as U, RLS)
  C-->>W: main[data-report-ready], then page.pdf(A4)
  W->>S: put reports/<project>/<report>.pdf
  W->>DB: report done (pages, bytes); email the link to members
  U->>API: GET /projects/:id/reports/:jobId
  API-->>U: { status }
  U->>API: GET /projects/:id/reports/:jobId/pdf (viewer)
  API-->>U: 302 CloudFront signed URL, 60 s
  U->>S: GET /reports/… through CloudFront + WAF (signature checked, OAC to the bucket)
```

- **The render token** (`render_token`, the `email_token` pattern with
  purpose `report`): 32 random bytes, stored as SHA-256, single use, 5
  minutes, for one project and one run (and an impact report's baseline,
  082), issued by the job as the requester.
  It is minted in its **own committed transaction**, because the browser
  presents it on another connection while the job's transaction is still
  open. `POST /auth/render-session` consumes it and sets a 10-minute session
  cookie whose JWT carries `scope: { p, r }`; `requireUser` refuses a scoped
  session anywhere but the report's own reads (`reports/scope.ts`). It is a
  new trust boundary: [security.md § Render tokens](./security.md#render-tokens).
- **The render** (`reports/render.ts`): a fresh browser, the token exchange
  in a context of its own (its answer carries the session cookie and the
  project's time zone), then the report's context (light theme, 1200 × 1600,
  the exchange's cookie, and the project's zone, so every date the page
  formats in the browser's own zone is the catchment's day as a browser
  there prints it, not UTC's, issue #521; an unknown or missing zone prints
  in `Africa/Johannesburg`, `renderTimeZone`), `page.goto`, a wait for
  `main[data-report-ready="true"]`, or the page's own "can't show this"
  message (no access, no run: failed at once, no retry), then
  `page.pdf({ format: 'A4', printBackground: true })` with the page's own
  margins; the running footer is the page's CSS (`@page` margin boxes,
  `report/printPage.ts`), so the PDF and the browser's print carry the same
  one. A hard timeout
  (`REPORT_RENDER_TIMEOUT_MS`, 90 s locally, 100 s in the Lambda) covers the
  whole thing, and the browser is closed in `finally`. A timeout or a browser
  crash is retried (3 attempts); Playwright's own messages (URLs, call logs)
  never reach the stored error. The token exchange fails for good only on
  the API's own coded refusal (`render_token_refused`); any other answer (a
  WAF rate-limit `403`, a `429`, a `5xx`) is retried. In production the
  renderer Lambda answers a request that waited on its queue past 4 of its
  token's 5 minutes as retryable without opening a browser (a burst of
  renders, two at a time: the token would be refused as final;
  `RENDER_REQUEST_MAX_AGE_MS`). Its answer carries that `retry` flag back, and the worker
  asks again with a fresh token after 2, then 4 minutes, up to 3 renders
  (`jobs/handlers/report-render.ts` `requestRenderAgain`). An answer that
  only says the request outwaited its token (`STALE_REQUEST_ERROR`: nothing
  was rendered; with render slots, below, only an SQS redelivery after a
  visibility timeout or a stalled renderer does it) is asked again at once
  and never counts toward the 3, up to 5 times (`MAX_EXPIRED_REQUESTS`).
- **Render slots** (`reports/renderSlots.ts`, `353_render_slot`; production,
  `REPORT_RENDERER=sqs`, only). The worker never has more render requests in
  flight than the renderer runs at once: `RENDER_CONCURRENCY` (2), the number
  `infra/reports.tf` gives the renderer's SQS trigger as
  `maximum_concurrency` (`local.renderer_concurrency`, both from one
  local). A `report_render`, `pack_render` or `applicant_pack_render`
  request job takes a slot (`app_render_slot_take`, under an advisory lock)
  *before* it issues its render token and sends; without one it goes back
  to the job table (`JobRelease`, its attempt given back) and asks again in
  15 s, keeping its place in a first-asked, first-sent line, so a burst
  (many Monday 07:00 schedules) waits in our queue, not in `render-requests`
  with its tokens dying. Each request sent on a slot is named first
  (`app_render_slot_sent`) by its request id, a one-way digest of its render
  token (`jobs/transport.ts renderRequestId`), which the renderer echoes in
  its answer (`requestId`, optional in the result schema). A slot frees
  when the answer *to that request* arrives (`lambda-worker.ts`, any
  outcome, before it is queued as a job), when the send fails, or on its own
  10 minutes after it was taken (a token's 5, a render's 2, a margin: the
  answer was lost or dead-lettered). A late or redelivered answer of an
  earlier request (an SQS redelivery, the first answer after an expired
  request was asked again, the answer of a slot that timed out and was taken
  again) frees nothing, so no more than `RENDER_CONCURRENCY` ever run. An
  answer with no `requestId` (a renderer older than 353) frees only a slot
  not yet named, which in practice is none: that slot frees on its 10
  minutes. Whenever a slot frees (an answer, a failed send, an expired slot
  reclaimed by a take) the oldest waiter whose job is still queued is made
  due at once and the worker woken (`app_render_slot_wake`: NOTIFY
  `job_queued` for the local worker; in production the answer's own worker
  invocation runs the tick that claims it), so a free slot never idles until
  the 5-minute tick. A waiter that stops asking (its report deleted) leaves
  the line as long after its last ask. One target (a report, a pack, an
  applicant's copy) is never in flight twice. A report's 1-hour answer
  window counts from its send (`report.sent_at`), not from when it was
  asked for; a report asked again (`requestRenderAgain`) that waits for a
  slot moves `sent_at` to each ask, so a live wait never reads as an
  unanswered send, and a wait whose job stops asking still fails it an hour
  on. **Rollout:** the request message is unchanged (an older renderer
  would refuse a new field), and the worker accepts answers with or without
  `requestId`, so the release order (worker first, then the renderer's
  image; deployment.md § Releasing) is safe; between the two, the old
  renderer's answers free nothing and its slots free on their 10 minutes.
  Locally (`REPORT_RENDERER=inline`) the job renders itself and takes no
  slot.
- **Storage** (`reports/storage.ts`, `STORAGE`): one S3 client.
  `local` (the default) is MinIO from docker-compose on :9002, bucket created
  on first use; `s3` is the private production bucket (SSE, 7-day
  lifecycle). The key is **derived from the ids**, never stored or taken from
  a message, so no row or message can point a download at another project's
  PDF. Downloads go through `GET /projects/:id/reports/:jobId/pdf`, which
  checks the viewer's membership on every click and redirects to a signed
  GET that expires after 60 s (issue #126; the trade-off against streaming
  the PDF through the API is in security.md § Reports). `REPORT_DOWNLOADS`
  picks the signer: `presigned` (the default) is a pre-signed MinIO/S3 GET;
  production's `cloudfront` is a CloudFront signed URL on the site's own
  `/reports/<project>/<report>.pdf` (`reports/cloudfrontSign.ts`, a canned
  policy signed with RSA-SHA256), which the distribution serves from the
  bucket through its origin access control, behind the WAF. The API never
  reads the bucket.
- **Email** (`reports/store.ts finishReport`): after a good render, in the
  job's transaction, to the requester if they asked and to members named at
  request time **who are still viewers or above**, through the existing mail
  transport (Mailpit locally, SES in production). The link is to the app's
  download page (`/projects/:id/reports/:jobId`), which needs the reader
  signed in and a member: the email grants nothing on its own. A failed send
  is noted on the report, not a failed job (the PDF is there to download).
- **Schedules** (`report_schedule` + recipients): weekly or monthly, at an
  hour in the schedule's own IANA zone (`reports/due.ts`, pure and tested
  under skewed process zones; an hour a daylight-saving change skips fires
  just after the gap, on its own day). Every tick (`jobs/runner.ts`) reads the
  enabled schedules through `app_report_schedules_to_check`, works out the
  latest due time, claims it atomically (`app_claim_report_schedule`: later
  than the last one, after the schedule was saved), and queues a render of
  the project's **latest run** (`runs/read.ts latestRunId`: the newest run of
  the model, never a newer scenario or forecast run while there is one) as the schedule's acting user (the editor who
  last saved it) with the dedupe key `report_schedule:<id>:<time>`. A time
  that finds no runs, or an acting user who is no longer an editor, queues
  nothing and says why on the schedule. Each schedule is handled on its own:
  if queuing its report throws, that schedule's transaction rolls back (no
  job without its report row), the error is logged
  (`report_schedule_failed`, name and code only), the schedule shows a fixed
  reason (`SCHEDULE_FAILED`, never the database's text), and the tick goes on
  to the other schedules and the rest of its work. The claimed time stays
  claimed, so that one time is lost and the next scheduled time tries again.
  A missed week is sent once, late; older misses aren't replayed.
- **Retention:** PDFs 7 days (the bucket's lifecycle in production); the
  tick deletes report rows after 8 days (`app_purge_reports`), and locally
  their MinIO objects too. A row deleted sooner (its requester's account
  or its project deleted, by the API or the operator's SQL) queues its PDF's
  removal: a trigger on `report` writes the ids to the owner-only
  `report_pdf_erasure` (395, issue #903), and each tick deletes up to 100 of
  those PDFs from storage (`reports/erasure.ts`; MinIO or the bucket, the
  worker's role holding `s3:DeleteObject` on `reports/*` only), dropping
  each entry once its object is gone and retrying the rest next tick.
  A render still in flight when its row goes stores its PDF after that
  removal, so whoever stored it asks `app_report_pdf_orphaned` (398, issue
  #911) right after: the inline render in its job, and for the renderer
  Lambda (no database) the worker on its answer, which names the project.
  No report of that id left: the ids are queued again and the next tick
  removes the late PDF. Locally `pnpm dev:s3:up` gives the `water-reports`
  bucket production's 7-day expiry rule too (`expire-reports` on
  `reports/`, `backend/scripts/s3-lifecycle.ts`).

Where the render runs (`REPORT_RENDERER`, `jobs/transport.ts`):

- `inline` (the default: local, CI, e2e): in the `report_render` job itself,
  with the Chromium Playwright installed for e2e (`pnpm test:e2e:install`),
  against `RENDER_SITE_URL` / `RENDER_API_URL` (the dev site and API; e2e
  points them at its own). The render holds the job's transaction open for its
  few seconds, the same trade the inline feed fetch makes; production never
  does this.
- `sqs` (production): the worker Lambda (a zip, in the VPC with no internet)
  can host neither Chromium nor a route to the site. `report_render` sends a
  versioned `render` message (ids and the token only) to `render-requests`
  and marks the report `rendering`. The **renderer Lambda**
  (`lambda-renderer.ts`, a container image from `backend/renderer.Dockerfile`
  on Playwright's image, 2 GB, 120 s, **outside the VPC**, no database, no
  secrets) opens the public site through CloudFront, stores the PDF, and
  answers with the outcome only on `render-results`. The worker finds the
  report still waiting (`app_report_render_target`) and queues a follow-up
  `report_render` job carrying the result, as the requester, which records
  it and sends the mail. A renderer that never answers leaves the report
  shown as failed after an hour; its DLQ alarms, and a request no renderer
  has taken for 30 minutes alarms too (`render-requests-age`, which exists
  before the renderer does); an answered failure logs `report_render_failed`,
  which alarms (`report-render-failed`).
- **Why a container image and not the worker:** Chromium and its libraries
  don't fit a zip Lambda comfortably, and the worker has no internet (no NAT,
  by design: [network.tf](../infra/network.tf)). The renderer mirrors the data
  feeds' fetcher: the one part that needs the internet sits outside the VPC
  and never touches the database.

### The evidence report

The report route has two modes. Plain (`?run=`), it assembles the catchment
report in the browser from the ordinary API reads. With `&evidence` (issue
#71, [ui.md § Evidence report](./ui.md#evidence-report)) it shows the
licensing evidence report, and the data comes from one server call:
`GET /projects/:id/runs/:runId/evidence-report`
(`backend/src/evidence/report.ts`) reads the named run, its recorded base,
the scenario, nominations, publications, history, ensembles and the other
applications on the same baseline in one read-only `withUser` transaction, recomputes the paired bands from the
stored members, and hands it all to the engine's pure builder
(`evidenceReport`, `packages/engine/src/evidence/`). The builder does no I/O
and nothing time-dependent, so the same input always gives the same
document: the refusal checks, the flags, page 1's rows and every section's
figures are decided there, and the frontend
(`lib/components/report/evidence/`, its own chunk) only draws them. That
includes page 1's licence impact by year class (`evidence-5`): the backend
loads the three daily series it reads and the project's `settings.outcomes`,
the builder computes the board, and the page only words it. One
builder is what lets an issued pack (WP-3.14) freeze the document as its
manifest and rebuild it to check the hash. The evidence report itself
prints from the browser only; `report_render` doesn't render it. The server
prints an issued pack instead (below), from its frozen manifest, so no
render session needs a second run.

### An evidence pack's PDF

Issuing a pack (119_pack_render; [evidence-pack.md § The PDF](./evidence-pack.md#the-pdf))
queues a `pack_render` job (`jobs/handlers/pack-render.ts`, as the issuer,
deduplicated per pack) that prints the pack's own page,
`/projects/:id/packs/:packId`, with the same machinery as `report_render`:
a render token for that pack (purpose `pack`, `render_token.pack_id`), a
render session that may read only the pack and its sign-offs
(`reports/scope.ts`: the frozen manifest holds the whole report, so the page
reads no run and not even the project), `main[data-report-ready]`, then
`page.pdf`. `inline` locally, `sqs` in production (a `render_pack` request,
a `rendered_pack` answer on the same two queues, `acceptPackRenderResult`
turning it into a follow-up job as the request's acting user).

What differs from a report:

- **Kept, not expired.** The PDF goes to its own bucket (`PACKS_BUCKET`,
  MinIO `water-packs` locally; production's is versioned under Object Lock
  with no lifecycle, infra/packs.tf) under a **content-addressed** key,
  `packs/<project>/<pack>/<sha256>.pdf`, uploaded with that SHA-256 as its
  checksum. A second render is a second object, never an overwrite.
- **Checked, then recorded once.** A production answer's hash is recorded
  only once the worker has HEADed that key in the packs bucket and found S3's
  stored checksum equal to it (`headPackPdf`, through an S3 interface
  endpoint). Only `app_record_pack_pdf` writes the pack's
  `pdf_key`, `pdf_sha256` and `pdf_pages`: from a running `pack_render` job
  of that pack, as its acting user, deriving the key from the ids and the
  hash; the first recorded stands. `GET /verify/:code` then answers the
  PDF's hash, so anyone holding the PDF can check it.
- **Its state** is the pack's (`pdf` on `GET …/packs/:packId`: ready,
  rendering, failed or none), read from its latest `pack_render` job
  (`evidence/packPdf.ts`); an editor asks again after a failure with
  `POST …/packs/:packId/pdf`. The download is a report's: a 60-second
  signed URL on `/packs/*` (`GET …/packs/:packId/pdf`).

The issue also queues a `pack_reproduce` job (`jobs/handlers/pack-reproduce.ts`,
154_pack_reproduce; [evidence-pack.md § Reproduction](./evidence-pack.md#reproduction)):
the worker reads the pack's reproduction bundle back from the packs bucket
(the same `s3:GetObject` on `packs/*` it HEADs PDFs with), checks it is the
recorded bytes and checks it without re-running; then fans the re-runs out
as `pack_reproduce_part` jobs, one per run, the headline pair, § 8, the
combined row's assessment and background, and each dam's firm-yield search
(302), the last one back recording the outcome (`app_finish_pack_reproduce`;
a stopped part fails the re-run, through its onDead or the tick's sweep). The pack's page
shows it (`reproduction` on `GET …/packs/:packId`); verify doesn't.

## Assistant

A chat about one project's model and results (issue #610,
`backend/src/assistant/`; the API in [api.md § Assistant](./api.md#assistant),
the counters in [data-model.md § Assistant usage](./data-model.md#assistant-usage-262_assistant_usagesql),
the controls in [security.md § Assistant](./security.md#assistant)). The
model is called from the backend only, never the browser, so the site's CSP
doesn't change. The assistant reads; it never writes the project. A
recommended change comes back as a proposal: a recalibration or a
correction the person loads into the Settings draft and an editor saves with
the normal Save, or a management change (an outcome goal, issue #640) an
editor makes a scenario on the run, to run and compare (§ Assistant tools
below).

In production the model call itself is made by the **model proxy**
(`lambda-model.ts`, `water-management-assistant-model`, issue #965): the
assistant Lambda reads project data under RLS from the private subnets,
which have no route to the internet, so it hands each call (one hop) to the
proxy through a Lambda interface endpoint and reads the provider's events
back as NDJSON. The proxy holds the Anthropic key, calls only its own
model, and has no database (deployment.md § The assistant, security.md §
Assistant). Locally the `anthropic` provider calls the API directly with
the developer's own key; without `ASSISTANT_MODEL_FUNCTION` there is no
proxy in the path.

```mermaid
sequenceDiagram
  participant B as Browser (panel)
  participant A as API (assistant routes)
  participant P as Postgres (RLS)
  participant X as Model proxy (Lambda, outside the VPC)
  participant M as api.anthropic.com
  B->>A: POST /projects/:id/assistant/messages {messages, runId?}
  A->>P: withUser: requireRole viewer, app_assistant_begin (rate, caps, count, reserve the turn's budget)
  A-->>B: 200 text/event-stream (or a JSON 4xx before any byte)
  loop each hop, at most ASSISTANT_MAX_HOPS
    A->>X: InvokeWithResponseStream via the Lambda VPC endpoint: system prompt + conversation + tool specs (no model)
    X->>M: Messages API, its own model and key
    M-->>X: stream events
    X-->>A: NDJSON: text deltas, tool calls, usage (or one error line)
    A-->>B: text / tool events (": keepalive" every 15 s)
    A->>P: each tool call: withUser(…, readOnly), RLS + the routes' withholding
  end
  A->>P: app_assistant_charge (tokens; settles the reservation)
  A-->>B: usage, done
```

- **One turn** (`orchestrator.ts` `runTurn`): the fixed system prompt
  (`prompt.ts`; nothing personal in it) and the page's conversation, cut to
  `ASSISTANT_MAX_INPUT_CHARS` from the oldest end, go to the provider. Each
  tool call it asks for runs in its own read-only transaction as the caller
  (`withUser(…, { readOnly: true })`), so RLS and the run routes' withholding
  decide what it reads, and its result is cut to
  `ASSISTANT_MAX_TOOL_RESULT_CHARS` before the model sees it. A malformed or
  unknown call becomes an error result the model reads, never a crash. The
  turn ends when the model answers in text, or with an `error` event past
  the hop cap, the output cap, the turn's `ASSISTANT_TURN_SECONDS`, or a
  provider failure. A client that goes away aborts the provider's call.
  Text a hop streams after a tool call starts a new paragraph: the
  orchestrator sends a blank line first (`textJoin`) unless the text so far
  already ends in one, so words before a tool call and the answer after it
  never run together on the page or in what the page sends back next turn.
- **Reserved, then charged** (`usage.ts`, 264_assistant_reservation): in
  the transaction that checked the role, before the stream starts, the
  message is counted and the turn's budget reserved: the least of
  `ASSISTANT_MAX_TURN_TOKENS` (150 K) and what each month's cap (the
  deployment's, the person's, the project's) has left after its spend and
  every other turn's reservation. A cap with less left than the turn's floor
  (`orchestrator.ts` `turnFloor`: its first call's input estimate plus a
  whole call's output, weighted) refuses the turn (429), and a conversation
  whose floor alone passes `ASSISTANT_MAX_TURN_TOKENS` is a 413. After the
  turn, whatever the outcome, its tokens are charged and the reservation
  settled in one transaction. A reservation never settled (its Lambda was
  killed) expires `ASSISTANT_TURN_SECONDS` + 120 s after it began, past the
  Lambda's timeout, and is then charged in full (Anthropic may have billed all
  of it), at the next begin or the job tick. A charge that arrives after its
  reservation was charged that way finds no reservation for its id and
  charges its tokens again (counted twice, never too little, by design);
  `app_assistant_charge` says so in its `reservation_missing` column
  (388_assistant_charge_missing_reservation), and the backend logs a warn
  `assistant_charge_no_reservation` with the reservation id and the turn's
  input and output tokens, nothing personal, so how often it happens can be
  counted in the logs (issue #880). The begin takes a reservation of
  at most 3600 s, so `ASSISTANT_TURN_SECONDS` is capped at 3480
  (`config.ts` `MAX_TURN_SECONDS`; a longer value, set for a slow local
  model, had made every message a 500). So the month's spend plus every
  reservation never passes a cap, however many turns run at once; turns
  aren't limited to one a person, since the second's budget is only what the
  first left.
- **Each turn's cost, recorded** (`pricing.ts`, 324_assistant_turn_cost;
  issue #641 Phase 1, shadow mode): the providers report the cache reads and
  writes inside each call's input (the Anthropic API's `cache_read_input_tokens`
  and `cache_creation_input_tokens`, every fallback attempt summed), and the
  charge records the turn's cost in micro-USD from a per-model price table:
  uncached input, output, cache reads and cache writes each at their own
  rate per million tokens, summed exactly and rounded up once a turn. The
  prices are the Anthropic API's list prices at its default global routing
  ([Pricing](https://platform.claude.com/docs/en/about-claude/pricing), read
  2026-12-01; Sonnet 5.5: $2 input, $10 output, $0.10 a cache read, $2.50 a
  5-minute cache write, per million tokens), a cache write at 1.25 × input
  (a 5-minute write, the only kind asked for).
  A model not in the table is recorded as an unpriced turn, never guessed;
  add its price before `assistant_model_id` names it (a unit test fails if
  Terraform's default has none). The `assistant_turn` log line carries the
  cache tokens and `costUsdMicros` too. The caps still count weighted tokens:
  nothing reads the cost yet.
- **The turn keeps to its budget** (`orchestrator.ts`): before every hop, the
  first included, the tokens so far, that hop's input at most and its output
  at most (×5) must fit the reserved budget. The hop's output cap
  (`maxTokens`, `ASSISTANT_MAX_OUTPUT_TOKENS` at most) is cut to what the
  budget leaves, and a hop left fewer than 256 output tokens ends the turn
  with `assistant_turn_limit` instead. Input is estimated high: the first
  hop by UTF-8 bytes (a byte-level tokenizer's tokens each cover at least one
  byte) plus 1,000 tokens of provider framing (Anthropic documents 346 for
  tool use) and 16 a message; each later hop from the provider's own count
  of the previous call's input plus the new messages by the same rule. A
  call a provider never reported usage for is charged at that estimate and
  its streamed output (bytes, no more than its cap). The residual: spend can
  pass the budget only if a provider counts more input tokens than bytes
  plus that framing, or writes past the `maxTokens` it was given; neither
  happens with the providers here, and `orchestrator.test.ts` holds spend
  within the budget against a provider at both limits.
- **Bounded per turn**: at most `ASSISTANT_MAX_TOOL_CALLS_PER_HOP` (4) tool
  calls run from one model call (the rest get an error result asking for
  them next hop, since a provider refuses a call left without a result), and
  the reserved budget above. The turn's signal (its deadline,
  or the client gone) goes to every tool call: `routes.ts`
  `runToolBounded` rejects at once when it fires, and caps each tool
  statement at 10 s (`SET LOCAL statement_timeout`), under the 15 s between
  the turn's deadline and the Lambda's timeout, since the Lambda's one pooled
  connection must be free for the charge.
- **Prompt caching** on the Anthropic API (`providers/anthropic.ts`): an
  `ephemeral` `cache_control` on the request, which caches up to the last
  cacheable block (the system prompt and the tools, then the turn so far),
  so each hop re-reads the turn so far at the cache-read rate. Cache reads and writes are still counted as input tokens,
  so the caps are stricter than the bill.
- **The caps** (`usage.ts`, 262, 264): weighted tokens (input + 5 × output) per
  project, per person across projects and for the whole deployment, each
  per UTC month, never passed (above), and messages per person per hour.
  The status (`GET …/assistant`) counts running turns' reservations as
  spent, so it shows what a new turn could have. Each turn logs one
  `assistant_turn` line with its token counts (no text), which an hourly
  alarm sums (infra/alarms.tf); a failed charge logs
  `assistant_charge_failed`, which alarms on one.
- **Providers** (`providers/`, one interface in `types.ts`): `off` (the
  default: no panel, no calls), `mock` (scripted answers and tool calls, for
  the tests and e2e; production refuses it), `ollama` (a local model), and
  `anthropic`, production's (through the model proxy there, directly with
  a developer's own key locally). ASSISTANT_PROVIDER picks one
  (`config.ts`). The Bedrock provider was removed with issue #965.
- **The stream** (`sse.ts`) is a plain `ReadableStream` body, so it takes the
  same path as the CSV downloads: the Node server pipes it locally, and in
  Lambda `http/lambdaStream.ts` pipes it in `RESPONSE_STREAM` mode
  (`assistant/routes.test.ts` drives it through the adapter). The keepalive
  comment keeps CloudFront's 35 s gap from cutting a slow tool call off.
- **No transcript is stored**, and no prompt or answer is logged: the server
  keeps only the token and message counts (`assistant_usage`, `assistant_rate`),
  each person's dollars and messages per UTC day (`assistant_day_usage`, 336)
  and, while a turn runs, its reservation (`assistant_reservation`, now
  holding its reserved dollars too). The dollar caps and the paced Free pool
  are checked when the turn begins and charged when it ends
  (`assistant/dollarCaps.ts`, `app_assistant_begin`; they refuse only while
  `BILLING_ENFORCED` is on; billing.md § Assistant dollar caps). The
  person's past chats are kept by the page in the browser's IndexedDB, never
  sent anywhere but as a new turn's conversation, and deleted on sign-out
  (docs/ui.md § Assistant).

### Assistant tools

The assistant (issue #610) answers from the project's own data through seven
read-only tools, `backend/src/assistant/tools/` (`READ_TOOLS` in
`readTools.ts`; the orchestrator adds `propose_settings`). Each validates the
model's arguments with zod (its JSON Schema is made from the same schema,
`common.ts` `specOf`), runs on the orchestrator's read-only transaction as
the member asking, reads the conversation's run or the project's latest
(`runs/read.ts` `latestRunId`: the model's own runs before a scenario's or a
forecast), and answers `{ ok: false, error }` in the API's words for a bad
argument, a missing run or node, or a withheld series:

| Tool | Reads | Kept small by |
| --- | --- | --- |
| `get_run_summary` | `readRun`: the catchment's figures, warnings, `summary.calibration`, plausibility, data quality (also allocations, water balance on request); the run's id, dates and kind, never its label, notes or maker | 30 warnings, short arrays, 4 significant digits |
| `get_settings` | the run's snapshot as it ran, or the project's merged over the engine's defaults (`mergeSettings`), model inputs only, picked by name (`MODEL_INPUT`), the calibration rules' sign-off as signed and its date, never the signer; each setting's kind beside it (`kinds`, `settingKinds.ts`) and its name in the app's words (`labels`: the engine's `settingLabels`, the run comparison's input-diff labels by path, `rainSource` → "Rain-source periods", `gr4j.x1` → "GR4J production store X1"), which the system prompt tells the model to use instead of keys | `keys` picks top-level settings |
| `get_network` | the run's model snapshot (or the project's model): each node's kind, drainage, area, dam (with its release rule), crops, a unit's operating rules where set (hands-off flow, supply rule, river pump, borehole rule), the transfers with their ids and rules, and the units, dams and gauges above each gauge | fields picked by name |
| `get_series` | `readSeries`: one series of a node or the catchment | monthly means (latest 120 months), water-year means, or up to 92 days |
| `get_gauge_fit` | the calibration site's `summary.calibration`; at another gauge, `calibrationStats` on its `outflow` and `observed_flow_check` over the run's calibration window and exclusions | the scores and a few annual volumes |
| `search_help` | `helpIndex.json`, no database | 8 hits, 700-character snippets |
| `get_run_readiness` | whether the model can run now, from the same check as the Run model button (the engine's `runReady.ts`: `runBlockers`, `unitsOnCatchmentRain`, `hasForecastRain`) on the project's saved model, settings and series kinds (never their values): the blockers in the button's words, the notes that only warn (units on the catchment rain), whether a forecast run is available, whether the caller may start one (editor), and a fixed line on what a run does not need (calibration site, observed flow, the EWR, A-pan, dams); the system prompt points every "can I run / what's missing" question at it | 20 units named in a note, the rest counted |

**Ids are named before the model reads them** (`tools/names.ts`
`withIdNames`, wrapping every tool, `propose_settings` included). Settings,
warnings and network rows refer to nodes, transfers and series by id
(`calibrationSiteNodeId`, a zone's `nodeId`, `rainStations.units` keyed by
node id, "gauge node <id>" in a warning), and the model used to quote them.
Each result is walked once: a known id becomes what it is in the app's
words ("the gauge 'Outlet weir'", "the hydrological unit 'Upper'", "the
transfer 'Upper → Outlet'", "the series 'Weir record'"), as a value, an
object key or inside a sentence; an id in a node field that matches no node
reads "a node that no longer exists". A field named `id` stays, beside its
own name, as what a tool takes for an argument (the tools take names too),
and the system prompt says never to quote ids. The names come from what the
tool's transaction already reads as the caller, under RLS: the project's
nodes, transfers and series, and the nodes of the conversation's run (a node
since deleted keeps its name there); names only, never values. The input
diff names the calibration site by its gauge too (engine `compare.ts`), so
a proposal card no longer shows "gauge node <id>".

The run reads the tools share with the run routes live in `runs/read.ts`
(`readRun`, `readSeries`, `readSeriesBulk`, `readDay`, `readModelInput`),
with the withholding inside them ([security.md](./security.md), #523 I), so
the two paths can't drift apart. The help guides and glossary are frontend
code, which the backend doesn't import: `pnpm gen:assistant:help`
(`scripts/gen-assistant-help.mjs`, Node's type stripping) copies them as
plain text into `backend/src/assistant/helpIndex.json`, one entry per guide
section and per glossary entry, and `scripts/guards/assistant_help_index.test.mjs`
(`pnpm test:guards`) fails until it is rerun after a help text changes.
`search_help` ranks entries by the query's words (title and aliases over the
summary over the text).

**`propose_settings`** (`tools/proposeSettings.ts`, issue #640) takes a
`goal` and a list of changes, each with its own reason, and checks them as the
app would without saving anything. The goal decides what may change, as data
in `settingKinds.ts`: each setting is `calibrated` (fitted to the observed
flow, or forcing that trades off against the fit: GR4J's X1–X4, the
calibration zones' own X1–X4, the pan coefficients and PE, the CHIRPS bias
settings), `input` (the rest of the
catchment and its data), `assessment` (what results are judged against: the
EWR, the Reserve's tables, the assurance threshold, the reporting window) or
`management` (the drought restriction, the allocation mode).

| Goal | May change | Apply |
| --- | --- | --- |
| `outcome` (the EWR, yield, assurance, supply) | management settings; a unit's or other water user's operating levers (`MANAGEMENT_NODE_FIELDS`: own runoff and upstream inflow to the dam, diversion, minimum level, release rule and amounts, outlet capacity, hands-off flow and whether it keeps the EWR, supply rule, river pump and trigger levels, borehole rule, irrigation efficiency, the crops' water source, an other user's fixed restriction); a transfer's rule (`MANAGEMENT_TRANSFER_FIELDS`: months, rates, daily cap, minimum dam storage, on or off, priority, hands-off flow); demand scaled (`demand.scale`) | a scenario on the conversation's run: the ops are checked as `POST /scenarios` checks them (`scenarios/schema.ts` `checkOps`), then applied to the run's input (`applyScenario`), and any problem is the tool's error |
| `recalibration` (the fit to observed flow) | calibrated and input settings | a settings patch, checked as a save (`SettingsPatch`, `checkedSettingsPatch`, the engine's resolver) |
| `correction` (a setup error the run shows) | input and assessment settings | as a recalibration |

So a calibrated parameter is a recalibration's only: changed for an outcome
it is refused, and the error tells the model to use a management lever or say
that none exists. An outcome goes through a scenario because that is where the
app judges a management change against its base, and where the EWR-keeping
rules run at all ([model.md §2.9g](./model.md#29g-the-ewr-in-the-baseline-assessed-and-reported-never-applied-engine-1840-issue-523-b4)).
The proposal has no free-text title: the server builds it from the changes it
accepted (`<goal>: <each change's label>`), and each change carries the
engine's input-diff lines for it alone (`diffInputs`) beside its reason, so the
card can never claim a change it doesn't make. A `summary` argument is refused
with that explanation. The system prompt (`prompt.ts`) states the same rules,
and asks that a recommendation never worsens a bias the run's own fit shows.

## Key choices

| Choice | Why |
| --- | --- |
| **Postgres, with RLS** rather than app-only checks | Per-project sharing is the core of multi-tenancy. RLS makes a forgotten `WHERE` clause fail closed. The runtime role can't bypass it. |
| **`double precision[]` per series** | A decades-long daily series is one row, not one row per day. The engine and the charts always want whole series ([data-model.md](./data-model.md#time-series-storage)). |
| **JWT in an httpOnly cookie** | No token in JS-readable storage. Same-origin behind CloudFront, so `SameSite=Lax` works. |
| **Plain SQL migrations** | The schema is mostly RLS policies and triggers, which an ORM would hide. |
| **uPlot** | Draws decades-long daily series quickly, and it's small. |
| **Static frontend** | Cheap hosting on S3 + CloudFront, and no server-side rendering to secure. |
| **Python importer first** | openpyxl reads a large `.xlsm` reliably in read-only mode. An in-browser SheetJS importer comes later ([plan.md](./plan.md)). |
| **A Postgres job table as the queue**, SQS only as a wake-up | One source of truth for status, debounce, dedupe and history the UI can show, with the same code locally (no SQS emulator) and in production. SQS adds the wake-up, a DLQ and the bridge to the non-VPC fetcher step 2 needs. |
| **Lambda + RDS PostgreSQL 17 (t4g.micro)** | Low, predictable cost for a low-traffic expert tool. Always warm, and the same `pg` code path as local. Trade-offs in [plan.md 6b](./plan.md#6b-terraform-additions-infra). |

## Repo layout

```
water-management/
├── package.json           Root scripts (setup / dev / db / build / check / test)
├── docker-compose.yml     Postgres 17 on :5434, Mailpit (SMTP :1026, UI :8026)
├── dev/postgres/          First-boot SQL: water_app role, water_test DB
├── packages/engine/       Model + shared types (vitest)
├── backend/               Hono API, migrations/, scripts/migrate.ts (vitest: unit + db), fixtures/feeds/ (synthetic feed sources)
├── frontend/              SvelteKit static app (vitest)
├── scripts/               check_root_scripts.mjs, guards/ + release/ (node:test), wbt-import/ (Python)
├── infra/                 Terraform
├── docs/                  This documentation
├── data/                 Generated client fixtures (gitignored; workbooks live outside the repo in ../project-water-management-source/)
└── .github/workflows/     CI, deploy (release-gated), security scans
```
