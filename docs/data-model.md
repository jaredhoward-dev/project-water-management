# Data model

Postgres 17 (locally in docker on `:5434`; in production RDS PostgreSQL 17, see
[deployment.md](./deployment.md)). The schema lives in plain SQL
migrations under `backend/migrations/` and is applied by a small runner
(`pnpm dev:db:migrate`). Migrations only move forward: production has run
every one since 2026-10-05, so never edit one that has shipped (`001_init.sql`
included); add a new numbered file instead.

The TypeScript shapes that mirror these tables are in
`packages/engine/src/project.ts`. The backend (storage and validation) and the
frontend (forms) share them. The HTTP contract is in [api.md](./api.md).

## Entity overview

```mermaid
erDiagram
  app_user ||--o{ project_member : "is member"
  app_user ||--o{ team_member : "is member"
  team     ||--o{ team_member : has
  team     |o--o{ project : "owns (nullable)"
  project  ||--o{ project_member : has
  project  ||--o{ node : has
  project  ||--o{ crop : has
  node     ||--o{ crop_area : plants
  crop     ||--o{ crop_area : "planted as"
  project  ||--o{ transfer : has
  node     ||--o{ transfer : "from / to"
  node     |o--o{ node : "drains into"
  project  ||--o{ time_series : has
  project  ||--o{ model_run : has
  model_run ||--o{ run_series : outputs
  project  ||--o{ run_nomination : "evidence history"
  model_run ||--o{ run_nomination : "nominated as"
  model_run ||--o{ run_uncertainty : "uncertainty ensembles"
  run_uncertainty |o--o{ run_uncertainty : "paired on (baseline)"
  project  ||--o{ scenario : "scenarios"
  model_run ||--o{ scenario : "base run of (cited)"
  scenario |o--o{ model_run : "ran as (nullable)"
  project  ||--o{ job : "background jobs"
  project  ||--o{ yield_result : "dam yields (040)"
  model_run ||--o{ scenario_sweep : "swept (062)"
  scenario_sweep ||--o{ scenario_sweep_member : "members"
  model_run ||--o{ seasonal_outlook : "outlook from (063)"
  seasonal_outlook ||--o{ seasonal_outlook_member : "members"
  project  ||--o{ project_import : "import reports"
  billing_account |o--o{ project : "bills (323)"
  billing_account ||--o{ subscription : "plan over time"
  billing_account ||--o{ usage_counter : "monthly counts"
  billing_account |o--o{ billing_event : "webhook events (326)"
  app_user ||--o{ project_import : "imported"
  app_user ||--o{ job : "acts as"
  project  ||--o{ data_feed : "scheduled feeds"
  app_user |o--o{ data_feed : "acts as (nullable)"
  project_member ||--o{ farm_link : "farmer's farms"
  node     ||--o{ farm_link : "linked farmers"
  project  ||--o{ note : "notes"
  node     |o--o{ note : "about (nullable)"
  model_run |o--o{ note : "about (nullable)"
```

## Tables and their workbook origin

| Table | Purpose | b023 workbook origin |
| --- | --- | --- |
| `app_user` | Account: email (citext, unique), display name, password hash (Argon2id PHC string; bcrypt until an older account's next sign-in, security.md); `locale` (a `language` code, NULL = not chosen; 080) and `volume_unit` (`m3` / `ML`, default `m3`), 050_user_locale.sql (WP-2.5); `data_exported_at`, the last data-subject export (the one-a-minute limit, 054_subject_export.sql); `terms_version` (the terms and privacy notice accepted at sign-up, their effective date `YYYY-MM-DD`, the engine's `LEGAL_VERSION`) and `terms_accepted_at` (stamped by the database, never the caller: `app_register` and the `app_user_terms_stamp` trigger, which also refuses to clear a record), both NULL for an account a script made, 087_terms_acceptance.sql; `farm_notice_version` (the farm view's "Before you look at your farm" notice acknowledged with "I understand", its effective date, the engine's `FARMER_NOTICE_VERSION`) and `farm_notice_accepted_at` (stamped by the database through the `app_user_farm_notice_stamp` trigger, which also refuses to clear a record), both NULL until acknowledged, 093_farm_notice.sql | none (the workbook has no users) |
| `language` | The languages a person or an invite can have (`code`), synced from the engine's language table; see [Languages](#languages-080_languagesql) | none |
| `team` | A group of users (name, creator) whose projects its members share; `settings` (jsonb, 055: the portfolio's traffic-light thresholds); `privacy_contact_name` / `_email` / `_postal` (168: whom to ask about the team's projects' personal information); see [Teams](#teams-002_teamssql-008_team_viewersql-055_team_settingssql) | none |
| `team_member` | (team, user, team role) | none |
| `project` | One catchment/place: name, description, optional `team_id`, `wua_name` (095_wua_name, issue #74: the WUA the farm pages' contact lines name, "Questions? Contact Vaalbank WUA."; NULL = "your WUA", 1–200 characters by a CHECK; not the team's name, which may be a consultancy's; every member reads it, farmers included, and an editor changes it), `time_zone` (an IANA name, `Africa/Johannesburg` by default, 058_project_time_zone: the calendar day its downloads are dated by, issue #45, and every other day the server counts or writes for a person: the alerts' today and 06:00 digest (059_local_day), feed health, the portfolio's ages, the farm view's freshness and forecast `madeOn`, and the zone server-rendered PDFs print in (`app_project_time_zone`, 217: the render-session exchange reads it for any member, issue #521); the API accepts only a zone the runtime knows, a CHECK bounds it to 1–64 characters, and SQL reads it through `app_time_zone(zone)` (059), which falls back to the default for a name Postgres's tz database lacks rather than raising). `settings jsonb` holds model-wide parameters (`ProjectSettings`) | One workbook. `settings` ← `[Crop demand]` A-pan and effective rain (plus `effectiveRainStoreMm`, the soil-water store, which the workbook doesn't have: default 25 mm, engine ≥ 0.14.0; and `lakeEvapFactor`, dam evaporation ÷ A-pan, default 0.75, engine ≥ 0.16.0), `[Farm demand]` Feb days (`[Farm spec]`'s method and Hi/Lo split were `flowShareMethod` and `hiLoSplit` until engine 1.105.0 retired them, issue #616: the importers no longer read them, `mergeSettings` drops them and [266](#flow-share-methods-retired-266_retire_flow_share_methodsql) removed them from stored projects), `[Flow Calibration Cfg]` (only the rain threshold and catchment area since engine 1.0.0, [064](#legacy-runoff-settings-removed-064_remove_legacy_runoffsql)), `[EWR Cfg]` pragmatic EWR, `[Home]` date window, `[Flow Calibration Cfg]` calibration window (`calibrationStart/End`) and `[Flow data]` rUseFlow (`calibrationFlowKind`). App-only keys (e.g. `calibrationSiteNodeId` (engine 1.41.0: where calibration scored, [model.md §2.10k](./model.md#210k-calibrating-at-a-gauge-inside-the-network-engine--1410); since engine 1.110.0, issue #659, the optional headline calibration location, null = auto; null from `mergeSettings`), `calibrationZones` (engine 1.106.0, issue #555: the gauges' calibration locations, each row `{ nodeId, enabled, calibrationStart, calibrationEnd, calibrationFlowKind, calibrationExclusions, qualityFlags, gr4j, fitRecord }`, [model.md §2.10n](./model.md); [270](#calibration-zones-270_calibration_sitessql) wrote `[]` into every project, which the engine reads as none), `calibrateAtOutlet`, `calibrationRest` and `unitParamsFrom` (engine 1.110.0, issue #659: the outlet's location ticked, what the units with no ticked location downstream take, and the units given another location's parameters; the outlet's location is the top-level calibration keys; never defaulted, so an absent key reads as before; [289](#calibration-locations-289_calibration_locationssql) wrote the first two into every project and moved an inner site into its row), `runoffModel`, always `'gr4j'` since engine 1.0.0: the run's record of its model, not a choice, `panCoefficient`, `chirpsBiasCorrection`, `chirpsFitPeriod` (engine 0.29.0), `chirpsQuantileMap` (engine 1.53.0, CR-23: the CHIRPS gap fill's opt-in quantile map, `{ wetDayMm }` or null, [model.md §2.4b](./model.md#quantile-map-engine--1530-cr-23); no SQL migration, null from `mergeSettings`), `gapRain` (engine 1.101.0, issue #604 R4-B: the product that fills the catchment rain's blank days, `{ product: 'chirps' \| 'era5l' \| 'chirpsThenEra5l', imergLate }` or null = CHIRPS alone, [model.md §2.4b](./model.md#gap-filling-product-engine--11010-issue-604-r4-b); no SQL migration, null from `mergeSettings`), `rainSource` (engine 0.30.0: periods whose catchment rain comes from `rain_catchment_alt_mm` × monthly factors, [model.md §2.4e](./model.md#24e-rain-source-periods-engine--0300-issue-40-b)), `pe` (engine 0.31.0: GR4J's potential-evaporation input, `{ kind: 'pan' }` or `{ kind: 'monthly', mm, source }`, [model.md §2.4a](./model.md#24a-rain-to-flow-gr4j-engine--050-issue-4); no SQL migration, since a project saved without it takes `{ kind: 'pan' }` from `mergeSettings`, what it always ran), `panCoefficientSource` (engine 0.31.1: free-text provenance of the pan-coefficient row, never read by the model), `lakeEvapFactorSource` (engine 1.49.0: free-text provenance of the dam evaporation factors, e.g. a lake-factor preset's note, [model.md §2.7a](./model.md) item 4; never read by the model; no SQL migration, '' from `mergeSettings`), `arealRain` (engine 1.13.0: the areal rainfall correction on GR4J's rain, `{ factors, method, source }` or null, [model.md §2.4g](./model.md#24g-areal-rainfall-correction-engine--1130); no SQL migration, null from `mergeSettings`), `unitRain` (engine 1.78.0, issue #482: each land unit's own rain, `{ mode, gaugeMapMm?, gaugeMapSource?, mapPeriod?, reference?, chirpsUnits? }` (`chirpsUnits`, engine 1.114.0: land unit id → `{ correction: 'bias' \| 'raw' }`, the units whose driver rainfall is their own CHIRPS; no SQL migration, absent = none; `satelliteUnits`, engine 1.126.0, issue #1007: land unit id → `'imerg' \| 'chirpsThenImerg' \| 'imergThenChirps'`, each unit's satellite rain in its CHIRPS's place, [model.md §2.4h](./model.md); no SQL migration, absent = CHIRPS), [model.md §2.4h](./model.md); `mode` is `'perUnit'`, the only flow generation method from engine 1.109.0, issue #658: the retired `'catchment'` (Fragmentation) still reads and the API stores it as `'perUnit'`, and [286](#fragmentation-retired-286_retire_fragmentationsql) moved every stored project to it), `apanBasis` and `apanUnits` (engine 1.117.0: what each unit's A-pan runs on, `'catchment'` or `'units'` (Model settings → Demand → A-pan from **CCWR A-pan (Hydrological Unit)**), null = the one row; and each land unit's own 12 monthly A-pan from the CCWR grid, `{ dataset, source, units: { <node id>: 12 months } }`, written by `POST …/map/unit-apan` and kept when the basis goes back; a copy or import remaps the node ids, [model.md §2.3b](./model.md); no SQL migration, absent = the one row), `effectiveRainFractionMonthly` (engine 0.43.0, issue #54: 12 effective-rain fractions 0–1 by water-year month, or null = `effectiveRainFraction` every month, [model.md §2.3](./model.md#23-irrigation-demand) step 7; no SQL migration, null from `mergeSettings`), `assuranceAnnualThreshold` (engine 0.32.0: the supply ratio at which a water year counts as met for the annual assurance of supply, default 0.9, [model.md §2.11a](./model.md#211a-assurance-of-supply-and-stress-classes-engine--0320-roadmap-wp-34)), `allocationMode` and `allocationTolerance` (engine 1.18.0, issue #72: what the registered volumes do to a run, `'none'` by default, `'cap'` or `'fullAllocation'`, and the comparison's band, a fraction in [0, 1), default 0.1, [model.md §2.12a](./model.md#212a-allocations-and-full-allocation-runs-engine--1180-issue-72); no SQL migration, `mergeSettings` gives a project without them the defaults), `ewrChargeSource` and `lowFlowMeasure` (engine 1.3.0, issue #64: what the EWR charge follows, `'pragmatic'` by default or `'ruleTable'`, and what low flows are judged on, `'total'` by default or `'baseflow'`, [model.md §2.9c–§2.9d](./model.md); pending the hydrologist; no SQL migration, `mergeSettings` gives a project without them the defaults), `ewrDailySource` (engine 1.77.0, issue #455: where the outlet's daily EWR comes from, the pragmatic EWR, the DRM TAB file or the DRM percentile tables, with the scaling and the tables, or null = the pragmatic EWR; an optional `[EWR options]` sheet imports it; [model.md §2.9f](./model.md); no SQL migration, null from `mergeSettings`; issue #617 adds the optional, display-only `tabFile` and `rulFile`, the parsed `.tab` and the `.rul`'s header, which no run reads, absent on earlier sources), `ewrSplit` (engines 1.94.0 – 1.104.x, issue #553: how the EWR was split between the units, `'flowShare'` or `'naturalMar'`; **retired in engine 1.105.0**, issue #615, when every run splits the EWR by each unit's natural MAR, [model.md §2.5b](./model.md): `mergeSettings` drops it, a patch's is stripped and [265](#ewr-split-retired-265_retire_ewr_splitsql) removed it from stored projects), `zeroRainRuns` with its multi-day accumulation fields from engine 0.20.0, `dataQuality`, `reportStart/End`) have no workbook cell; missing keys take `defaultProjectSettings()`. Five keys are **not model inputs**, so runs don't record them and saving only them leaves `updated_at` alone: `responsibleAuthority` (163, `projects/authoritySettings.ts`: who decides the project's licence applications), `ewrHeadline` (issue #444, `projects/ewrHeadlineSettings.ts`: `{ source: 'auto' } \| { source: 'pragmatic' } \| { source: 'ruleTable', siteNodeId }`, which EWR test the results are judged by, `auto` by default and for an absent key; a copy remaps its site; no SQL migration), `autoRun` (WP-2.11, `runs/autoRun.ts`), `outlook` (issue #53 R5, R6, `projects/outlookSettings.ts`: `{ season: { startMonth, startDay, endMonth, endDay } \| null, planningShare: number \| null, review: { month, day } \| null }`, null = the engine's defaults, 1 October – 30 April, 0.8 and the review on 1 January, confirmed by the client (O3, O6, issue #90); how a seasonal outlook is set up; no SQL migration) and `outcomes` (issue #53 R4, `projects/outcomeSettings.ts`: `{ yearClassMethod: 'auto' \| 'terciles' \| 'quintiles', riskCutoffs: { reserveMonthsMet, daysBelowEwr }, siteNodeId }`, each metric `{ lower, increasing }` shares or null = the engine's defaults, pending the hydrologist, and `siteNodeId` the Reserve site, null = the outlet or a gauge with a rule table (checked when it changes; a copy remaps it with the rule tables' sites); how the Runs tab's outcome matrix reads a demand sweep; no SQL migration, the API resolves an absent key to the defaults). Access is the row's: every member reads it, an editor changes it |
| `project_member` | (project, user, role) | none |
| `node` | A network element: `farm`, `gauge` or (engine ≥ 0.22.0, migration 011) `user`, an other water user, `downstream_node_id` (tree to one outflow gauge), area, dam and diversion parameters, irrigation efficiency and return flow | `[Network]` (name, type, upstream links reversed into one downstream link) + `[Farm spec]` (every numeric column) |
| `irrigation_system` | A project's irrigation systems (migration 198, engine ≥ 1.72.0, [model.md §2.3](./model.md#23-irrigation-demand)): `name`, `efficiency` (0 < e ≤ 1), `preset` (the SABI 2021 system it started as, NULL for the project's own) and `sort_order`. A trigger seeds every new project with the six SABI rows (through `irrigation_system_seed`, SECURITY INVOKER since migration 200, which `water_app` can't execute: only the project-insert trigger calls it); the backfill added a row "Imported, NN %" for each efficiency in use that none matched. Read from viewer up (201; a farmer or an applicant reads none of it), written by editors | none (the workbook import adds "Workbook, NN %" rows) |
| `crop` | A crop with 12 monthly crop factors (water-year order, Oct … Sep), a display `sort_order` (003) and `irrigation_system_id`, its default irrigation system (198, ON DELETE SET NULL; NULL = none). 061's own `irrigation_efficiency` was turned into a system by 198 and dropped | `[Crop demand]` crop table (b023 has no per-crop efficiency) |
| `crop_area` | Planted m² per (farm node, crop), and `irrigation_system_id`, the crop's system on that unit (198; NULL = the crop's default). A unit's efficiency is its plantings' systems blended by yearly requirement ([model.md §2.3](./model.md#23-irrigation-demand) step 6) | `[Farm demand]` crop-area grid |
| `land_cover` | A land-cover patch on a farm (migration 013, engine ≥ 0.24.0, [model.md §2.5a](./model.md)): `node_id`, `cover_class` (`eucalyptus`, `pine`, `invasive`, `invasiveRiparian`, `other`), `area_km2` ≥ 0, `density_pct` 0–1 (condensed cover), `factors jsonb` null or `{ mar, lowFlow }` each 0–1 (CHECKs). Part of the model document, rewritten whole on save like `crop_area`; cascades with its node. RLS viewer/editor policies, same-project trigger on `node_id`, indexes on `project_id` and `node_id` | none (b023 has no land cover) |
| `borehole` | An individual borehole on a farm or other user (migration 043, engine ≥ 0.36.0, WP-3.9, [model.md §2.7d](./model.md)): `node_id`, `name` (1–200 chars), `capacity_m3_day` ≥ 0, `annual_cap_m3` ≥ 0 or null (no cap; per water year), `mode` (`none`, `supplemental`, `primary`, `emergency`), `emergency_below_pct` 0–1, `target` (`direct`, `dam`), `depletion_factor` 0–1 (CHECKs). They add to the node's combined `borehole_capacity_m3_day` (012), whose `stream_depletion_lag_days` they share. Part of the model document (`ProjectModel.boreholes`, present only when there are any), rewritten whole on save like `land_cover`; cascades with its node. RLS viewer/editor policies plus `borehole_select_farmer` (own linked farms only), same-project trigger on `node_id`, indexes on `project_id` and `node_id` | none (b023 has no boreholes) |
| `demand_object` | A demand object on a unit (migration 088, engine ≥ 1.7.0, issue #54 item 2b, [model.md §2.7f](./model.md)): `node_id` (a farm node; the API refuses any other), `name` (1–200 chars), `category` (`domestic`, `municipal`, `industrial`, `livestock`, `irrigation`, `external`, `other`), `sizing` (`monthly`, `perUnit`), `monthly_m3_day` float8[12] or null, `unit_count` and `litres_per_unit_day` ≥ 0 or null, `loss_pct` 0 ≤ l < 1, `monthly_factor` float8[12] or null, `return_pct` 0–1, `priority` (`first`, `shared`, `last`), `priority_rank` smallint or null (migration 169, engine ≥ 1.64.0, issue #343: its rank within `first` or `last`, 1 supplied before 2, equal ranks pro rata, CHECKed to 1–99; null = 1, so every object saved before it runs unchanged; ignored on a `shared` object; the API's `rank`), `destination` (`internal`, `external`), `enabled`, `schedule` jsonb or null (migration 105, engine ≥ 1.17.0, issue #90 Q4: date windows with a factor on the daily demand, 0 = off; a non-empty array of at most 24 windows, each window's shape and dates checked by the API, `[]` stored as null), `population` float8 ≥ 0 or null (migration 127, engine ≥ 1.44.0, issue #123: the people a domestic or municipal object serves, for its basic-needs floor of 25 l a person a day; null = a per-unit object's count), `source` text or null (migration 139, engine ≥ 1.56.0, issue #54 Q11: where its number comes from, `meter`, `aadd`, `perCapita` or `other`, CHECKed to that list; the API refuses a source whose sizing the object doesn't have; null = not recorded), `water_source` text or null (migration 170, engine ≥ 1.65.0, issue #344: where its water comes from, `dam` or `river`, CHECKed to that list; null = the dam), `river_pump_m3_day` and `river_pool_m3` float8 ≥ 0 (finite) or null (its river abstraction's pump capacity, null = no limit, and pool, null or 0 = none; read only under `river`), `monthly_unit` text or null (migration 199, engine ≥ 1.72.0: the unit a monthly object's demand is entered and shown in, `ls` or `m3s`, CHECKed; null = m³/day; display only, `monthly_m3_day` holds the demand), `note` (≤ 1000 chars) (CHECKs, including: a monthly object has its 12 values, a per-unit one its count and litres, an external one returns nothing). Part of the model document (`ProjectModel.demandObjects`, present only when there are any), rewritten whole on save like `borehole`; cascades with its node. RLS viewer/editor policies plus `demand_object_select_farmer` (own linked farms only, so a linked contributor reads their own units' too, 045), same-project trigger on `node_id`, indexes on `project_id` and `node_id` | a unit's gross demand typed over the [Farm demand] crop formula (the importer maps the excess to a `monthly` object, scripts/wbt-import) |
| `transfer` | A structured transfer rule: from/to node, months, max rate m³/s, optional daily cap, min source storage %, enabled, `priority` (integer, lower moves first; equal priorities share a source dam pro rata, engine ≥ 0.16.0; migration 006 set it to each rule's old position in id order), `monthly_rate_m3s` (migration 090, engine ≥ 1.14.0: float8[12], the max rate per water-year month Oct–Sep, 0 = off that month; NULL, every existing row, = the max rate in the listed months; when set, `months` and `max_rate_m3s` are kept as the months with a rate above 0 and the largest rate, and the API refuses a model where they disagree); a river off-take (migration 091, engine ≥ 1.14.0, [model.md §2.6a](./model.md)): `source` (`dam` default, `river`), `hands_off_m3_day` (≥ 0 or NULL = none), `hands_off_ewr` (default false), `loss_pct` (0 ≤ l < 1, default 0), `sizing` (`demand` default, `capacity`), `top_up_dam` (default false) (CHECKs); every existing row is a dam transfer, and the API refuses an off-take that isn't unit to unit or whose destination drains into its source; canal seepage back to the river (migration 126, engine ≥ 1.42.0): `loss_return_pct` (0–1, default 0 = none returns, every existing row) and `loss_return_node_id` (FK → `node`, ON DELETE SET NULL, NULL = the source; the API refuses a unit that isn't the source or a farm downstream of it along the river; indexed, and the same-project trigger checks it with `from_node_id` and `to_node_id`); out of the catchment (migration 224, engine ≥ 1.86.0, [model.md §2.6](./model.md#26-transfers-transfers)): `to_node_id` NULL, a dam rule only (CHECK `transfer_external_from_dam`; every existing row names a unit; a farmer sees such a rule from a linked farm through `transfer_select_farmer`'s `from_node_id` arm); a diversion curve (migration 308, engine ≥ 1.113.0, [model.md §2.6a](./model.md)): `sizing` may be `diversionCurve`, with `diversion_coefficient` (> 0), `diversion_exponent` (finite), `diversion_max_pct` (above 0 to 1, NULL = 1), `diversion_flow_unit` (`L/s`, `m3/s`, `m3/day`, `Ml/day`) and `diversion_flow_basis` (`modelled`, `natural`; NULL = modelled), all NULL by default (every existing row) and CHECKed in range, and CHECK `transfer_diversion_curve`: a `diversionCurve` row has its coefficient, exponent and unit (migration 311: or a curve by month); a split between destinations and a curve by month (migration 311, engine ≥ 1.114.0, [model.md §2.6 and §2.6a](./model.md)): `split_node_ids` (uuid[], two to five, in order, a NULL element = outside the catchment, a dam rule only, CHECK `transfer_split_external_from_dam`; `to_node_id` is its first element, CHECK `transfer_split_first`; none the source, `transfer_split_not_source`) and `split_pct` (float8[], each 0 < p ≤ 1, adding up to 1 within 0.0001, none twice, CHECK `transfer_split` through `transfer_split_valid`), both NULL (every existing row) = all of it to `to_node_id`; arrays on the row, not a child table, so transfer's own policies cover them (a child table's farmer policy and transfer's would read each other); the same-project trigger `transfer_split_same_project` checks each element against the rule's project, a node's delete deletes the rules sending a share to it (`transfer_split_node_deleted`, as `to_node_id`'s ON DELETE CASCADE does for the first), and `transfer_select_farmer` gains an arm: a farmer linked to any split destination sees the rule; `monthly_diversion_coefficient`, `monthly_diversion_exponent`, `monthly_diversion_max_pct` (float8[12] each, Oct–Sep, a NULL coefficient = a month up to its rate, CHECK `transfer_monthly_diversion` through `transfer_monthly_diversion_valid`), only on a `diversionCurve` row and then with the one curve NULL (CHECK `transfer_monthly_diversion_sizing`); NULL (every existing row) = the one curve every month. No data is rewritten | `[Transfers]` "Draw From" parameters. The hand-written InOut formulas become the rule itself (see [model.md §2.6](./model.md#26-transfers-transfers)). |
| `time_series` | A daily input series, stored as one array per (project, kind, name). A flow record may carry `site_node_id`, the gauge node inside the network it was measured at (084, [Gauge records](#gauge-records-084_gauge_recordssql)); none = the outlet. So may catchment or CHIRPS rain: the land unit whose own rain it is (209, [Unit rain series](#unit-rain-series-209_unit_rain_seriessql)); none = the catchment's. `kind` is free text in the table; the API and `pnpm import:project` accept only `SERIES_KINDS` (engine 0.30.0 adds `rain_catchment_alt_mm` and `rain_reanalysis_mm`, read only by a rain-source period; engine 0.38.0 adds `evap_apan_mm`, a daily A-pan evaporation record in mm that replaces the monthly `apanMm` means on the days it covers, [model.md §2.3a](./model.md#23a-daily-a-pan-evaporation-engine--0380-issue-45); engine 1.104.0 adds `evap_et0_mm`, a daily FAO-56 reference ET record that GR4J reads as its PE under a monthly PE row, model.md §2.4a *Daily reference ET*; neither with a migration, since `kind` has no CHECK). A run stores the first series of every kind in `run_input_series`, the daily A-pan included. It also stores, with no `series_id`, what it read from the shared cell cache rather than a stored series: the reference cell's CHIRPS, and (engine 1.101.0, `settings.gapRain`) ERA5-Land as `rain_era5l_mm` and IMERG Late as one `rain_imerg_late_mm~<version>` per version, so `loadRunInput` reproduces them. `product` / `product_version` (032) and `day_boundary` (033) describe the values. `name` tells several series of one kind apart; a run uses the first of each kind by name, in the name's byte order whatever the database's collation ([Which series a run reads](#which-series-a-run-reads)) | `[Flow data]` columns G–K: gauge flow, logger flow, catchment rain, CHIRPS rain, forecast rain. Column F (Pitman flow) is not a series kind from engine 0.10.0 ([audit P1](./engine-audit.md)); rows of that kind left in an older database are ignored by runs. With the importer's `--gauge-as-reference`, the gauge column becomes `flow_reference_m3s` (a reference gauge, which runs never read; [model.md §2.10](./model.md#210-calibration-statistics-flow-calibration-cfg)) |
| `model_run` | One run: who and when, `engine_version`, date window, an **input snapshot** (`inputs jsonb`) and a small `summary jsonb` (the engine's `RunSummary`; from engine 1.105.0 it carries `drought`, the drought badge's headline that the project list and team portfolio read in their one query, issue #620, [model.md §2.15b](./model.md#215b-drought-badge-spi-and-spei-issue-620); a key in the jsonb, so no migration, and a run from before has none), plus the modeller's written `notes` (007) and a `pinned` flag (015), the only columns that change after the run is made, `scenario_id` (024), the scenario that made it (null for a run of the live model, and once that scenario is deleted), `from_scenario` (188), true for a run a scenario made whether or not the scenario still exists, and `trigger` (042): `manual`, `auto` for the re-run after new data, or `forecast` for a forecast run (WP-2.12) | A "Calc. Model" press plus the `[Log]` entry |
| `scenario` | Named overrides on a base run (024, WP-3.2): `base_run_id`, `ops jsonb`, `ops_sha256`, `owned_node_ids`, `op_names` (047), `owner_user_id`, `status`, and the answers to the evidence report's Appendix C prompts `purpose_need`, `mitigation`, `monitoring` (129), and the WULA it models `wula_number`, `wula_works` (294); its mitigation alternatives are `scenario_alternative` rows (298); see [Scenarios](#scenarios-024_scenariossql) | none (the workbook is copied by hand for a what-if) |
| `yield_result` | A dam's firm yield or storage–yield curve on a saved run or scenario (040, WP-3.6): `run_id` or `scenario_id`, `node_id`, `kind`, `params`, `points`; see [Yield results](#yield-results-040_yieldsql) | none (the workbook has no yield analysis) |
| `assessment` | A cumulative impact assessment (145, WP-3.11): several scenarios on one base run, each alone and all together, run as one `assessment` job; optionally also on a full-allocation background run (`background_run_id`, 295); `status` (`pending` / `complete` / `refused` / `failed`), `problems`, `report` (the `CumulativeReport`); editors only; see [Assessments](#assessments-145_assessmentsql) | none |
| `assessment_member` | One scenario of an assessment (145): its `name`, `origin`, `ops` and own nodes copied from the scenario at insert, then once its run alone (`summary`) or its `problems` | none |
| `scenario_sweep` | A scenario sweep (062, issue #53 R2): a base run × named op sets, run as one `sweep` job; `base_run_id`, `job_id`, `name`, `status` (`pending` / `complete`), `engine_version`; see [Scenario sweeps](#scenario-sweeps-062_scenario_sweepssql) | none (the workbook is copied by hand for each what-if) |
| `scenario_sweep_member` | One member of a sweep (062): `position` (0–11), `name`, `ops`, `ops_sha256`, then once its outcome: `status` (`pending`, `done`, `problems`, `failed`), `problems`, `summary` (the `RunSummary`), `series` (catchment-level outcome series), `start_date` / `end_date` | none |
| `seasonal_outlook` | A seasonal outlook (063, issue #53 R5): a base run × a season (`decision_date`, `season_end`) × demand `levels`, over the record's analogue years, run as one `outlook` job; `planning_share`, `analogue_years`, `status`, `result` (the engine's summary), `engine_version`; see [Seasonal outlooks](#seasonal-outlooks-063_seasonal_outlooksql) | none (the sketch S3 was worked by hand) |
| `seasonal_outlook_member` | One level in one analogue year of an outlook (063): `level_position`, `water_year`, `status` (`done`, `failed`), `member` (the engine's `OutlookMember`) or `problems`; written once, complete | none |
| `run_series` | One daily output array per (run, node, key). `node_id` null = catchment-level; otherwise a node of the **run's own** model snapshot, not a foreign key to the live `node` table (since 024: a scenario run has nodes the live model doesn't, and a node deleted from the model keeps its series in earlier runs) | Element-sheet columns (storage, spill, outflow, deficit, EWR shortfall…) and `[Flow data]` natural flow and simulated outflow. `meta` is `{ label, unit }`, plus `publishedBy: 'DWS'` and `station` on the outlet's `observed_flow` / `observed_flow_other` when it holds a record a DWS river-gauge feed wrote whole (232, #523 G8: shown to share links and applicants at any holder count; runs/publishedRecords.ts). The trigger `run_series_published_mark` (235) strips the two keys from any row it can't trace to such a record: not the outlet's observed flow, a scenario run, or a run whose input of that kind (`run_input_series.series_id`) isn't a DWS feed's for that station, whole. A gauge inside the network keeps its record as the node's `observed_flow` when it is the calibration site, else as `observed_flow_check` (engine ≥ 1.90.0, issue #554, never marked) |
| `project_import` | What the importer flagged when the project was imported (017): file name, source, importer version, who and when, and the notes and unmapped report as jsonb. Written once by the import, never changed; see [Import reports](#import-reports-017_project_importsql) | The whole workbook (or project file), as the browser importer read it |

Model names are one line (migration 189, issue #385): `node.name`,
`crop.name`, `borehole.name` and `demand_object.name` each have a CHECK
refusing the engine's `NAME_CONTROL_CHARS` (C0, DEL, C1, U+2028, U+2029).
The migration first made every stored name one line, as the engine's
`oneLineName` does, a node or crop name it made equal to another in its
project (ignoring case) taking " (2)", " (3)" …, an empty one "Unnamed";
schedule labels in `demand_object.schedule` likewise. Run input snapshots,
model revisions and scenario ops (hash-pinned) keep the names they were
written with; a scenario's resave may keep them, and a restore cleans them
on the way in ([api.md § Model
data](./api.md#model-data)).

### Field mapping details

| `node` column | Farm spec column | Notes |
| --- | --- | --- |
| `area_km2` | Total area farms (km²) | The unit's runoff area: GR4J on its own rain (Per unit; until engine 1.109.0 also the share runs under Fragmentation, which set its natural MAR share), `RainToM3`, land cover, and the area shares the natural MAR shares fall back to ([model.md §2.5](./model.md)) |
| *(dropped)* `area_hi_km2` / `area_lo_km2` | Farm area high / low MAP | The retired *Hi/Lo* method. Neither read nor written since engine 1.105.0 (issue #616, [266](#flow-share-methods-retired-266_retire_flow_share_methodsql)); migration 366 dropped them (issue #836) |
| *(dropped)* `flow_share_manual` | External fragmentation (%) | The retired *Specific* method (0–1). Neither read nor written since engine 1.105.0 (issue #616, [266](#flow-share-methods-retired-266_retire_flow_share_methodsql)); migration 366 dropped it (issue #836) |
| `pct_upstream_to_dam` | "Upstream inflow above dam (%)" | The share of upstream inflow that enters the dam (engine ≥ 0.9.0). The workbook's formula applied it to the water passing below the dam; the client confirmed the label's meaning ([model.md Q1](./model.md#3-workbook-quirks-and-suspected-bugs)). Defaults to 1 (a dam on the river). |
| `pct_runoff_to_dam` | Farm runoff above (into) dam (%) | |
| `dam_capacity_m3` | Composite dam capacity (m³) | |
| `dam_initial_pct` | Initial dam volume (%) | |
| `dam_min_pct` | (not imported; the workbook's "Min dam volume" is the transfer minimum) | The dam's **minimum operating level** (dead storage, engine ≥ 0.16.0, Q5): irrigation draws only above `capacity × dam_min_pct`, and transfers keep `capacity × MAX(rule min, dam_min_pct)`. Migration 006 reset every stored value to 0; the importer writes 0 |
| `divert_capacity_m3_day` | Downstream diversion back to dam | The workbook enters m³/s and converts it. We store m³/day. |
| `dam_area_full_m2` | (none) | Dam surface area when full, m² (≥ 0, nullable; engine ≥ 0.16.0, [audit N2](./engine-audit.md)). NULL = unknown: runs estimate 7.2 × capacity^0.77 m² (Maaren & Moolman 1985; capacity ÷ 3 m before engine 1.63.0) and warn (W6). The importer writes NULL |
| `dam_area_exponent` | (none) | b in A = A_full × (S / capacity)^b, 0 < b ≤ 3 in the column (the API takes 0 < b ≤ 1 from engine 1.63.0: no basin has b > 1), default 0.7 (Liebe et al. 2005) |
| `dam_seepage_per_day` | (none) | Seepage as a fraction of storage per day (0–1), default 0; it joins the farm's outflow (less the share lost, below) |
| `dam_curve` | (none: b023 has no survey) | Migration 041, engine ≥ 0.35.0 ([model.md §2.7a](./model.md), "Dam geometry, losses and releases"): the dam's survey rows `[{levelM, areaM2, volumeM3}]` as `jsonb` (an array of at most 200, CHECK); NULL = the power-law area. On the node rather than a child table: always read and written with the node, so the node's RLS covers it (members, and a farmer's own linked nodes). The API checks each row's shape and the engine's save rule the monotonicity |
| `dam_release_rule` | (none) | `none` (default), `passInflow` or `fixed` (CHECK): a release before irrigation |
| `dam_release_m3_day` | (none) | m³/day per water-year month (12 values ≥ 0, CHECK): the fixed release, or the pass-inflow target; NULL = none (fixed) / the EWR required at the node (pass inflow) |
| `dam_outlet_capacity_m3_day` | (none) | Most the outlet releases per day (≥ 0); NULL = no limit |
| `dam_seepage_return_pct` | (none) | Share (0–1, default 1) of the seepage returning below the dam; the rest leaves the catchment |
| `dam_survey_date` | (none: b023's capacity is undated) | Farms (migration 110, engine ≥ 1.30.0, issue #67, [model.md §2.7g](./model.md)): the day the capacity (and survey curve) was surveyed, `date`. NULL (every existing row) = not recorded |
| `dam_sediment_pct_per_year` | (none) | Share (0–0.2, CHECK) of the surveyed capacity lost to sediment a year, linear both ways from `dam_survey_date`: capacity on day t = `dam_capacity_m3` × MAX(0, 1 − rate × years since the survey). NULL or 0 = none. CHECK `node_sediment_needs_survey`: a positive rate needs a survey date |
| `dam_in_service_from` | (none) | The first day the dam holds water, `date`; before it the farm has no dam. NULL = the whole run |
| `abstraction_from` | (none) | Farms and users: the first day the unit abstracts, `date`; before it its crops', demand objects' and own demand are 0. NULL = the whole run. The API refuses the three dam fields off a farm, this one on a gauge, and a date that isn't one (the engine's `developmentProblem`, through `modelRuleProblems`); the table checks only the rate's range and its survey date |
| `irrigation_efficiency` | (from "Irrigation return flow (%)" r: e = 1 − r, floored at 0.01, or 1 when r = 0) | Application efficiency e, 0 < e ≤ 1 (CHECK), default 0.9, drip (099_drip_default_efficiency, issue #90; 0.8 from 006 until then, and stored rows kept their values), the engine's `NEW_FARM_IRRIGATION` (engine ≥ 0.16.0, [audit N1](./engine-audit.md)): abstraction demand = crop requirement ÷ e. Since 198 only the engine's fallback for a planting with no irrigation system (an older document): the app shows the unit's plantings' systems blended, read-only |
| `return_flow_fraction` | (1 − e when r > 0, else 0) | Share r of the irrigation water supplied that infiltrates and returns to the river the same day, `0 ≤ r ≤ 1 − irrigation_efficiency` (CHECK `node_return_flow_within_losses`, with 1e-9 of float slack); default 0.1. Engine ≥ 1.71.0: migration 197 backfilled it from 006's `loss_return_fraction` β (the share of the losses) as β(1 − e) and dropped that column, which 006 had backfilled from `return_flow_pct` and dropped |

| `user_demand_m3_day` | (none: b023 has no such element) | Kind `user` only (migration 011, engine ≥ 0.22.0, [model.md §2.7c](./model.md#27c-other-water-users-engine--0220-roadmap-wp-133)): demand from the river, m³/day per water-year month (12 values ≥ 0, CHECK); NULL = none |
| `user_return_pct` | (none) | Kind `user` only: share (0–1) of what it takes that returns below it the same day; default 0 |
| `user_restriction_pct` | (none) | Kind `user`, Priority only (engine 1.86.0, migration 223): its fixed restriction, the share (0–1) of its demand it gives up in a curtailment and under the drought restriction rule, no basic-needs floor; NULL = none (CHECK 0–1) |
| `borehole_capacity_m3_day` | (none: b023 has no groundwater) | Farms and users (migration 012, engine ≥ 0.23.0, [model.md §2.7d](./model.md)): most pumped per day, m³/day; NULL = no boreholes (every existing row) |
| `borehole_rule` | (none) | `supplemental` (default), `primary` or `drought` (CHECK); the API refuses `drought` without a farm dam and any borehole on a gauge |
| `borehole_trigger_pct` | (none) | Drought rule: runs while the dam is below this fraction of capacity (0–1, default 0.3) |
| `stream_depletion_frac` | (none) | Share d (0–1, default 0) of the pumping taken from the river at the node |
| `stream_depletion_lag_days` | (none) | Lag time constant k (0–36 500 days, default 0 = same day) |
| `user_priority` | (none) | Kind `user` only: `senior` (default) or `junior` (CHECK), shown as Priority / Non-priority (model.md §2.7c). The API refuses crop areas and transfers on a user node |
| `supply_rule` | (none: b023 irrigates from the dam only) | Farms only (migration 060, engine ≥ 0.42.0, WP-3.8, [model.md §2.7e](./model.md)): `damFirst` (default, every existing row: the dam only), `riverFirst`, `trigger` or `runOfRiver` (CHECK). The API refuses a rule other than `damFirst` on a gauge or user, a pump capacity on a gauge, `trigger` without a dam and `runOfRiver` with one |
| `pump_capacity_m3_day` | (none) | The river pump's capacity, m³/day (≥ 0, CHECK); NULL = no limit; on a farm inert under `damFirst`. On an other water user (engine ≥ 1.58.0, no migration: 060's column has no kind check) its own river pump, [model.md §2.7c](./model.md); the column comment from 060 still says farms only. Stored per day, not as pumps × m³/h (the form's calculator) |
| `supply_trigger_pct` | (none) | `trigger` only: switch to the river below this fraction of dam capacity (0–1, default 0.4) |
| `supply_stop_pct` | (none) | `trigger` only: switch back to the dam at this fraction (0–1, default 0.6); the API refuses one below the trigger |
| `crop_water_source` | (none: b023's crops draw on the dam) | Farms only (migration 170, engine ≥ 1.65.0, issue #344, [model.md §2.7j](./model.md)): where the unit's crops take their water, `dam` (default, every existing row: the dam side under the supply rule) or `river` (a river abstraction of their own beside the dam), CHECKed to that list. The API refuses `river` (or a crop pump or pool) off a farm (`modelRuleIssues`, `cropSourceKind`) |
| `crop_river_pump_m3_day` | (none) | The crops' river pump capacity, m³/day (≥ 0, finite, CHECK); NULL = no limit (the run warns). Read only under `river` |
| `crop_river_pool_m3` | (none) | A pool at the crops' river pump, m³ (≥ 0, finite, CHECK); NULL or 0 = none. It starts a run full and is storage only (engine ≥ 1.86.0, issue #523 B2: no rain, no evaporation, no area; engines 1.65.0–1.85.x estimated a surface from the capacity for its evaporation). Read only under `river` |
| `crop_share_dam`, `crop_share_river`, `crop_share_remote` | (none: b023's crops draw on the dam) | Farms only (migration 202, engine ≥ 1.73.0, issue #408, [model.md §2.7k](./model.md)): the crop supply table, the share (0–1, CHECK) of the crop demand asked of the unit's dam side, the river (the crops' river abstraction, above) and another unit's dam. All three NULL (default, every existing row) = no table: the crops take `crop_water_source`. The API refuses shares not adding up to 100 % and a table off a farm (`modelRuleIssues`, `cropShareSum`, `cropShareKind`) |
| `crop_remote_node_id` | (none) | FK → node, ON DELETE SET NULL, indexed, same project (the node's same-project trigger checks it with `downstream_node_id`): the unit whose dam gives `crop_share_remote`. The API refuses a remote share without another unit with a dam, or with one this unit drains into (`cropRemoteNode`, `cropRemoteDam`, `cropRemoteLoop`). The model store sets it with the topology, once every node exists |
| `crop_remote_cap_m3_day` | (none) | The pipe or canal's capacity from that dam, m³/day (≥ 0, finite, CHECK); NULL = no limit (the run warns) |
| `hands_off_m3_day` | (none: b023 leaves only priority users' demand) | Farms only (migration 114, engine ≥ 1.32.0, WP-3.8, issue #204, [model.md §2.7h](./model.md)): the hands-off flow, `float8[]` of 12 m³/day values by water-year month (Oct–Sep), left in the river before the river pump and River to dam take anything (on a farm with no dam, before what it irrigates straight from the river). NULL (default, every existing row) = none. CHECK 12 values, none NULL, none negative |
| `hands_off_ewr` | (none) | Farms only (migration 114): also leave the EWR required at the farm (its cumulative requirement) in the river, as a river off-take's `transfer.hands_off_ewr` does. `false` (default, every existing row). Keep = MAX(the month's hands-off amount, the EWR when ticked) |
| `divert_monthly_m3_day` | (none: b023's one m³/s) | Farms only (migration 114): River to dam's capacity by water-year month, `float8[]` of 12 m³/day values; when set it replaces `divert_capacity_m3_day` (0 in a month = no diversion, a dam filled in winter only). NULL (default) = the one value all year. CHECK 12 values, none NULL, none negative. The API refuses any of the three off a farm (the engine's `modelRuleIssues`, `operatingKind`) |
| `ewr_site` | (none: b023 checks the EWR at every gauge) | Gauges (migration 086, engine ≥ 1.5.0, [model.md §2.7b](./model.md)): whether the EWR is assessed here. `true` (default, every existing row); `false` only on a gauge (CHECK `node_ewr_site_gauge`), never the outlet (a model rule the API applies on save). False = the gauge charges nobody and a Reserve rule table there is skipped |
| `ga_property_area_ha` | (none) | Farms and other users with boreholes (migration 089, engine ≥ 1.12.0, [model.md §2.7d](./model.md)): the property's size, ha (0 to 10 000 000), for the GN 538 groundwater volume. NULL (default, every existing row) = unknown: the run shows the 40 000 m³/a ceiling and warns |
| `ga_rate_m3_ha_year` | (none) | Same: the GN 538 Table 2 rate for the property's quaternary, m³/ha/a, CHECK one of 0, 45, 75, 150, 275, 400. NULL = not looked up. Volume = min(area × rate, 40 000), context only |
| `reach_loss_frac` | (none: b023 routes every outflow whole) | Any node (migration 203, engine ≥ 1.75.0, issue #444, [model.md §2.6b](./model.md)): the share f (0–1, CHECK `node_reach_loss_frac_range`; 1 with a cap is WRSM's fixed monthly Bedloss) of the flow the node passes downstream lost into the river bed in the reach to the next node, out of the catchment. 0 (default, every existing row) = none. The API refuses one on the outlet (`modelRuleIssues`, `reachLossOutlet`), which has no reach below it |
| `reach_loss_max_m3_day` | (none) | The reach's loss at most, m³/day (≥ 0, finite, CHECK `node_reach_loss_max_size`); NULL (default) = no cap. Read only with `reach_loss_frac` > 0 |
| `baseflow_loss_m3_day` | (none) | A unit's base-flow loss (migration 222, engine 1.86.0, issue #523 B1, [model.md §2.6b](./model.md)): m³/day of its own runoff lost to groundwater, MIN(this, runoff), out of the catchment (≥ 0, finite, CHECK `node_baseflow_loss_size`). 0 (default, every existing row) = none. Units only (`modelRuleIssues`, `baseflowKind`) |
| `baseflow_gain_m3_day` | (none) | A unit's base-flow gain: m³/day joining its runoff every day from outside the catchment (≥ 0, finite, CHECK `node_baseflow_gain_size`). 0 (default) = none. Units only |
| `reach_loss_frac_monthly` | (none) | Bed losses by water-year month (migration 319, engine 1.116.0, [model.md §2.6b](./model.md)): 12 shares in [0, 1], Oct–Sep (CHECK `node_reach_loss_frac_monthly_range`: 12 values, no NULL). When set it replaces `reach_loss_frac`, which is kept but inert; 0 in a month = no loss that month. NULL (default, every existing row) = that one share all year |
| `reach_loss_max_monthly_m3_day` | (none) | The bed losses' cap by month, m³/day (12 values ≥ 0, finite, CHECK `node_reach_loss_max_monthly_size`); replaces `reach_loss_max_m3_day` when set. NULL = that one cap (or none) all year |
| `baseflow_loss_monthly_m3_day` | (none) | A unit's base-flow loss by month, m³/day (12 values ≥ 0, finite, CHECK `node_baseflow_loss_monthly_size`); replaces `baseflow_loss_m3_day` when set. NULL = that one value all year. Units only |
| `baseflow_gain_monthly_m3_day` | (none) | A unit's base-flow gain by month, as the loss (CHECK `node_baseflow_gain_monthly_size`); replaces `baseflow_gain_m3_day` when set. Units only |

Every percentage is stored as a **fraction 0–1** (CHECK constraints enforce the
range).

Ordering: `sort_order` (on `node`, and on `crop` since 003) is only for display. The engine works out the
calculation order from the tree (upstream first, with `sort_order` as the
tie-break). The workbook's row-order rule ("upstream elements must be listed
first") therefore disappears.

The backend checks these on every `PUT /model`: node names are unique, the
references stay inside the same document, the graph is a tree, and there is
exactly one node with no downstream (the outflow gauge). The engine
(`buildTopology`) enforces the last two again and throws, so a run never picks
one of several outlets by array order.

## Time-series storage

A daily series is stored as **one row with a `double precision[]` array** plus a
`start_date`. `values[i]` is the value on `start_date + i` days, and `NULL`
elements mean "no reading".

Why arrays and not one row per day:

- **Size and speed.** A multi-decade daily record is well over ten thousand days. One row per day would be
  that many rows per input series and, for outputs, days × (nodes × keys) rows per run
  (millions of rows per run, each with ~24 bytes of tuple overhead). An array is
  one TOASTed value (8 bytes a day raw, compressed on disk). It loads with one index
  lookup and goes straight into a `Float64Array` in the engine.
- **The access pattern is whole-series.** The engine always needs a full series,
  and a chart fetches one series at a time. Nothing queries "flow on 3 March
  across all projects".
- **Simplicity.** There is no extension to install (TimescaleDB is not
  available on Aurora or RDS) and nothing to partition.

Trade-offs we accept: updating one day rewrites the whole array (fine, since
inputs are uploaded in bulk), and SQL date-range aggregates need `unnest … WITH
ORDINALITY` (fine for occasional reports).

In SQL, read an array in one pass (`unnest("values") WITH ORDINALITY`), never
by subscripting it once a day (`"values"[i]` over `generate_subscripts`):
each subscript of a TOASTed array detoasts the whole array, so finding the
first and last filled day of a daily record of some 16 000 days took 6.8 s
that way (a client-sized run's
CHIRPS choice, `chirpsSeriesChoice`, and the feeds' `runSeries` /
`targetSeries`; fixed, `runs/seriesSpan.db.test.ts`).

**How a run's outputs are written (304_run_series_store_cost.sql).** A
client-sized run stores 432 `run_series` arrays, ~7 million values (~56 MB
raw, ~22 MB on disk). `storeRun` (`runs/execute.ts`) writes them so that
storing costs about 0.5 s instead of ~3.7 s (docs/followups.md § V1 run
budget):

- **Binary parameters.** Each array goes as a Buffer in Postgres's
  `array_recv` format (`db/float8Array.ts` `float8ArrayParam`, bound as
  `$n::float8[]`), not as `{…}` text, which was ~95 MB to format in Node and
  as much for the server to parse. The values stored are the ones the text
  path stored: non-finite as NULL, -0 as 0.
- **Constant series built in the server.** A series holding one value
  throughout (113 of the 432, mostly zeros) is bound as `array_fill(c,
  ARRAY[n])`, the same array with nothing sent.
- **lz4.** `run_series."values"` compresses with lz4 (pglz was half the
  insert's server time). Rows from before 304 stay pglz; both read the same.
- **Signed from the bytes sent.** The stamp's digest takes each series'
  SHA-256 from the backend's own parameter bytes, which are `array_send`'s
  (`app_run_signing_digest`, [security.md § Run stamps](./security.md#run-stamps)); verifying still
  hashes the stored rows.
- The next batch is built while the database takes the last.

The column, its type, the values and every reader are unchanged, so nothing
reading `run_series` (charts, exports, compare, evidence packs and their
reproduction bundles, farm views, share links, the assistant) changed, and
neither did any run's digest or stamp. WP-4.9 (run outputs in S3) stays the
plan for when storage *size*, not the time to store a run, needs it.

### Which series a run reads

A project may hold several series of one kind (001: unique by project, kind
and name). A run reads one per kind: of the series with no site, the first of
each kind **by name**; at each site (a gauge's records, a unit's own rain),
the first of each kind by name among that site's (`runs/execute.ts`
`loadLiveInput`, `SELECT DISTINCT ON (site_node_id, kind) … ORDER BY
site_node_id NULLS FIRST, kind, name COLLATE "C"`). The rain-for-each-unit
proposal names a unit's own CHIRPS series the same way (`feeds/fromUnits.ts`).

"By name" is the **byte order of the name's UTF-8** (`COLLATE "C"`, code point
order): digits and capitals before lower case ("RAIN-B logger" before
"average gauge"), any non-ASCII letter after every ASCII one ("Zeta" before
"Ärea"). It doesn't depend on the database's collation, which differs between
builds of Postgres for the same name: the local docker image
(`postgres:17-alpine`, musl) sorts `en_US.utf8` by byte, while production RDS
(glibc) sorts it linguistically ("average gauge" before "RAIN-B logger").
Until issue #523 the query used the database's collation, so a project whose
series of one kind differed in case or punctuation order could run on one
series locally and another in production. Everything else that names the
series a run reads uses the same order through the engine's
`compareSeriesNames`: the Data tab's in-use marks, the data preview and "a
new series will replace…" (frontend `lib/series/pick.ts`), the fit record's
"forcing changed since fit" sources, and the scripts that read an exported
document (`fit-sweep`, `pan-sensitivity`, `import:project --fit`;
`backend/scripts/fit-project.ts` `inputSeriesOf`). Lists shown to people
(the Data tab, the export) keep the database's order; only the pick is
pinned. A rename (`PATCH …/series/:id { name }`, issue #556; refused for a
series a data feed or an API key writes by name, a key's series list
included, [§ API keys](#api-keys-039_api_keyssql)) can therefore
change which series the next run reads; the Data tab says which before it
saves (`renamePickChange`). A run stores no series name (`run_input_series`
is keyed by kind, with the series id), so the export, the report and the run
comparison name a series by its current name. An API key may not add a second outlet series of a kind
(100_key_series_kind.sql), since it could name one to sort first. The local
and CI databases already sort by byte, so no DB test fails if `COLLATE "C"`
is dropped: `series/pickOrder.test.ts` checks the two queries' text instead.
Before a release that carries this, list the production projects whose pick
moves (series of one kind whose linguistic and byte orders differ;
deployment.md runbook).

Because the pick is by name, a new series can take over from a record no one
chose to replace (issue #561: a boundary feed's 60-day "CHIRPS boundary"
sorted before a workbook's 16-year "Rainfall CHIRPS satelite (mm)"). So a
data feed never writes a new series that sorts ahead of one of its kind
holding a record (409 `series_takes_over`, `feeds/routes.ts`
`refuseTakeOver`; the boundary and per-unit proposals name theirs to sort
after), and a run records the CHIRPS series it read and the others of that
kind, the outlet's and each land unit's own, with their first and last day
with a value
(`model_run.inputs.seriesChoice`, engine ≥ 1.90.0, `runs/execute.ts`
`chirpsSeriesChoice`), and warns when another spans more of the run
([model.md § Which CHIRPS series the run
reads](./model.md#which-chirps-series-the-run-reads-engine--1900-issue-561)).
An upload of a new series that would sort first says so before it is saved
("this one will replace “…” in runs", frontend `lib/series/pick.ts`
`newSeriesEffect`), so no path adds a series that takes over unseen.

The other way round goes unseen too: the series sorting second keeps
everything a feed writes into it out of the runs. A feed writing a series
"(boundary)" beside a workbook's gap-filler that no feed writes fills the
feed's series, while runs read the gap-filler, which stops at its last day,
and the run's span check stays quiet because the gap-filler still covers
every day of the run (issue #670). So Run readiness and the Data rows name
both whenever a feed's series (the outlet's, with days still the feed's own,
031_feed_days) is not the one read, and warn when the one read has no feed
and ends before the feed's (frontend `lib/components/series/feedShadow.ts`;
[ui.md § Runs & results](./ui.md#runs--results)). The fix stays the pick by
name: rename or remove the series read (a feed's own series keeps its name),
or, for CHIRPS, **Replace** it from Rain from the boundary
([maps.md](./maps.md#rain-from-the-boundary)).

### Series provenance (032_series_provenance.sql)

`time_series.product` and `product_version` say what the values are, e.g.
`CHIRPS` `2.0` (a b023 workbook's CHIRPS column), `CHIRPS sat` `3.0` or
`CHIRPS rnl` `3.0` (the CHIRPS feed's two daily products). Both or neither;
`NULL` = not recorded. The product is recorded apart from the version, and a
change of either is a change of forcing: v2.0 and v3.0 differ by an
era-dependent factor, and v3.0's `sat` and `rnl` disaggregate the same
pentads with different daily timing (issue #40 part c).

- **Set by** an upload (`PUT …/series` with `product` + `productVersion`; a
  replace that doesn't say clears it), a merge into an empty or new series,
  an import or project document, a copy, a data feed (the series it creates
  or, confirmed, replaces), a restore (the revision's label comes back with
  its values), and `PATCH /projects/:id/series/:seriesId` (a person saying
  what an existing series is, logged as `series.labelled`).
- **Kept** by a merge. A merge of days labelled with another product or
  version into a series holding values is refused (409): replace the series
  whole, or use another name. A data feed never merges into a series holding
  another label, or an unrecorded one, without an owner's confirmation
  ([architecture.md § Data feeds](./architecture.md#data-feeds)).
- **Read by** runs: each input series' label goes into the run's snapshot
  (`inputs.series[kind].provenance`), so the run comparison can say the
  version changed, and into the live model input, which the in-browser fit
  records as the fit's `forcing.chirpsSource`
  ([model.md §2.10b](./model.md)). The model never reads it, though a
  rain-source period's summary carries its series' label
  (`summary.rainSource.periods[].seriesProvenance`), so run comparison shows
  a change of the alternative gauge's product.
- **Not only CHIRPS.** The Upload form asks CHIRPS series for one of the
  known CHIRPS products, and the alternative catchment gauge
  (`rain_catchment_alt_mm`) and the reanalysis (`rain_reanalysis_mm`) for a
  free product and version (e.g. `SASSCAL AWS` `1`, `ERA5` `1`), optional
  (engine 0.30.0, issue #40 (b)).

### Series source and unit (107_series_source.sql)

Issue #66. For any series, what 032's product and version can't say:

- **`time_series.source`**: where the values came from, free text of 1–200
  characters on one line: a DWS station id (`DWS X1H001`), an agency, a file,
  or the data feed that wrote them. `NULL` = not recorded.
- **`time_series.source_unit` / `source_unit_factor`**: the unit the values
  were given in (`l/s`, `ML/day`, `cm` …) before the series routes converted
  them to the kind's canonical unit (engine `units.ts`), and the factor applied
  (`1` = none). Both or neither (`time_series_source_unit`); `NULL` = not
  recorded, as on every series stored before 107. Written by the routes from
  the upload itself, never by hand: the conversion is a fact of the upload, and
  a `PATCH` naming it is refused.
- **Set by** an upload (a replace records exactly what it was, so one without
  a source clears it), a merge into a new or empty series, a data feed on the
  series it creates or replaces (`"CHIRPS daily rainfall data feed"`, `"DWS
  gauge flow data feed, station A2H012"`), an import (the file's `source`,
  `sourceUnit`, `sourceUnitFactor`, and nothing when the file has none, so a
  project round-trips exactly), a
  copy, a restore (`series_revision` keeps all three with the values), and
  `PATCH /projects/:id/series/:seriesId` with `source` (logged as
  `series.labelled` with `origin: { from, to }`).
- **Kept** by a merge into a series holding values: its earlier days didn't
  come from the new file, so the series keeps its own record (each merged
  file is still converted on the way in).
- **Read by** runs: the input snapshot records each series' as
  `inputs.series[kind].origin = { source, unit, factor }` (absent on runs
  before 107), so the run comparison says when a series now comes from
  somewhere else or was given in another unit, and a fit records its
  calibration record's (`fitRecord.observedOrigin`), so the fit is flagged
  when it changes. The model never reads it.
- RLS and grants: columns on `time_series` and `series_revision`, covered by
  their existing policies and `water_app`'s table grants; no foreign key.

### Days edited by hand (212_series_hand_days.sql)

Issue #477 (a). A person can set or clear one day of a series (`PUT
/projects/:id/series/:seriesId/days/:date`, [api.md § Time
series](./api.md#time-series)), and an edited record must never pass as the
raw one, so each series remembers which days were typed in:

- **`time_series.hand_days`**: a `datemultirange` like `feed_days` (031), on
  the row every write already locks and rewrites, so it changes in the same
  statement under the same RLS. `NULL` = no day.
- **Set by** a hand edit (`series/merge.ts` `mergeSeries` with `byHand`): the
  day it changes, a cleared day included. A value equal to the stored one
  changes nothing and marks nothing.
- **Released by** a person's upload or paste that writes the day (a merge's
  blank day leaves it), and all at once by a replace (`replaceSeries`).
- **Never written over** by a data feed or an API key's ingest: `mergeSeries`
  gives each hand day of their incoming days the stored value (or blank)
  back (`keepHandDays`), so the next fetch or push can't undo a correction.
  Hand edits are therefore allowed on a feed-filled series; the edit also
  takes the day from the feed (`feed_days`), as any write of a person's does.
- **Kept by a series revision** (`series_revision.hand_days`), so a restore
  puts the marks back with the values; a copy and the project document
  (`handDays`, inclusive `[from, to]` pairs) carry them too.
- **Shown** as `SeriesMeta.handDays` (inclusive `[from, to]` pairs): the Data
  tab's row mark, Series details and the chart's points
  ([ui.md § Data](./ui.md)). The history logs each edit as `series.merged`
  with `entry: 'hand'` and the `date`, with a revision to restore. A run's
  input snapshot doesn't record the marks yet (its values and hash do record
  the edited values).
- RLS and grants: columns on `time_series` and `series_revision`, covered by
  their existing policies and `water_app`'s table grants; no foreign key.

### Series day boundary (033_series_day_boundary.sql)

`time_series.day_boundary` says how a series' days were built from
sub-daily readings (issue #40 (b) amendment 5, [model.md
§2.4e](./model.md#24e-rain-source-periods-engine--0300-issue-40-b)):
`'08:00'` = each day is 08:00 to 08:00 the next morning, booked to the day
it starts (the manual-gauge convention); `'00:00'` = midnight to midnight;
`NULL` = daily values as uploaded (a CHECK allows only these). The browser
makes an hourly or other sub-daily CSV into days (each timestamp closes
its interval; a depth added up, a flow averaged, a part first or last day
left out, issue #829) and sends the boundary with the values.

- **Set by** an upload (`PUT …/series` with `dayBoundary`; a replace that
  doesn't say clears it), a merge into an empty or new series, a copy, and
  the project document (export and import).
- **Kept** by a merge. A merge that says the other boundary (`null`
  included) into a series holding values is refused (409), the same splice
  rule as the product/version guard above.
- **Kept by a series revision** (`series_revision.day_boundary`, 033), so a
  restore puts the boundary back with the values, as it does the product
  and version. The model never reads it.
- water_app's existing `time_series` grants and RLS policies cover the
  column.
- Checked by the same rules in the database (`CHECK`s) and the engine
  (`provenanceError`): 1–40 letters, digits, spaces, dots, dashes or
  underscores for the product, 1–20 without spaces for the version.

### Gauge records (084_gauge_records.sql)

`time_series.site_node_id` says an observed or logger flow record was
measured at a **gauge node inside the network** (engine ≥ 1.4.0, issue #64,
[model.md §2.10d](./model.md#210d-hydrologist-plausibility-checks-engine--0250-issue-4-phase-6));
`NULL` = the outlet, which every series was before.

- **Read by** a run (`runs/execute.ts` `loadLiveInput`): the outlet's
  records are the first of each kind by name among the series with **no
  site**, as before; each gauge's are the first of each flow kind by name
  among its own, given to the engine as `<kind>@<node id>`. A run's
  plausibility checks read a gauge's record, so does a gauge EWR site's own
  EWR test, and so do calibration and the run's calibration statistics when
  `settings.calibrationSiteNodeId` names that gauge (engine ≥ 1.41.0,
  [model.md §2.10k](./model.md#210k-calibrating-at-a-gauge-inside-the-network-engine--1410);
  the API checks a new site is such a gauge with a record, and a copy or an
  import moves it with the node ids). From engine 1.90.0 a gauge with both
  a gauge and a logger record is checked on one of them by every reader
  but calibration (`gaugeCheckKind`: the kind the run's calibration scores,
  engine-audit.md G2, provisional), and stores it as its
  `observed_flow_check` when it isn't the calibration site. The run stores it like any
  input series (`run_input_series.kind` = that key, the values in
  `series_blob`), so `loadRunInput` reproduces it; 084 redefines
  `run_input_series_series_kind` (from 056) to compare the kind before the
  `@` with the series'.
- **Only a flow record, or a land unit's rain** ([§ Unit rain series](#unit-rain-series-209_unit_rain_seriessql)), has a site (`time_series_site_kind` CHECK, 209; 084's `time_series_site_flow_only` allowed flow only).
- **A plain uuid, not a foreign key**, on purpose: deleting the gauge from
  the model must neither delete its record (a cascade) nor quietly make it
  the outlet's (SET NULL would change what the outlet calibrates against).
  The record keeps its site, the run leaves it out with a warning, and the
  Data page shows "its gauge is no longer in the model" until an editor
  moves it.
- **Same project on write**: `time_series_site_same_project` runs
  `assert_same_project('site_node_id')` when the column is set. The API
  (`PATCH …/series/:id { siteNodeId }`) also requires a gauge above the
  outlet (for rain, a farm with an area, 209), and logs a move as
  `series.site_changed` (`{ site: { from, to } }`, node names, "the outlet",
  or "the catchment" for rain).
- **Kept** by an upload, a merge, a data feed and the ingest (none writes the
  column). **Carried** by a copy and the project document (`siteNodeId` on a
  series), both moved to the new project's gauge id; an import refuses a
  site that isn't a gauge above the outlet in the file's own model, and the
  export leaves out a site whose node has gone. **Kept by a series
  revision** (`series_revision.site_node_id`, 085_series_revision_site.sql):
  `recordSeriesRevision` reads the series' site as it records the revision,
  and a restore (`POST …/series/:id/revisions/:revId/restore`) sets it back,
  so a deleted gauge record comes back at its gauge, never quietly at the
  outlet. When that gauge has since left the model the restore is refused
  (`409`: restoring it would make it the outlet's record; bring the gauge
  back from the model's history first). A revision recorded before 085 has
  no site and restores to the outlet.
- water_app's existing `time_series` grants and RLS policies cover the
  column. Farmers never read `time_series` (020), and the catalogue guard's
  farmer list says so (`FARMERS_NEVER_READ`).

### Unit rain series (209_unit_rain_series.sql)

A land unit (a farm node; issue #482, [model.md §2.4h](./model.md)) may have
rain of its own: its own gauge (`rain_catchment_mm`) or its own
area-weighted CHIRPS (`rain_chirps_mm`, the from-units feeds,
[maps.md § Rain for each unit](./maps.md#rain-for-each-unit)). It is a
`time_series` row like any other, with `site_node_id` = the unit.

- **Read by** a run (`runs/execute.ts` `loadLiveInput`) as the first of each
  rain kind by name among the unit's own series, keyed `<kind>@<unit id>`
  (engine `unitRainSeriesKey`). Every run with a land unit reads it (Per unit,
  the only method since engine 1.109.0; before, only `settings.unitRain` `perUnit`);
  the catchment's rain is still the first of each kind among the series with
  no site, so a unit's series never stands in for it. The run stores and
  reproduces it like a gauge's record (`run_input_series.kind` = the key; 084's
  kind check compares the part before the `@`).
- **Which node**: `time_series_site_kind` allows a site on the two rain kinds;
  `time_series_site_land_unit` requires the node to be a farm of the same
  project (`check_violation` otherwise), and 084's same-project trigger still
  runs. The API (`series/site.ts`, for `PATCH …/series/:id`, a restore and an
  import) also asks for an area above 0. Checked on write only, like a gauge's
  record: the series outlives its unit (a plain uuid), and a run leaves out a
  unit key whose node is gone or no longer a land unit.
- **Not the project's freshness**: `dataUntil` (the project list, the
  portfolio, `series/lastDay.ts` `recordedRainUntilSql`) counts the
  catchment's rain only, the series with no site.
- **A unit's feed keeps its series the unit's**: a CHIRPS feed whose config
  carries a `unit` mark (`feeds/config.ts` `UnitMark`) writes into a series
  the from-units route created empty and sited at the unit. If that series is
  deleted, the feed's next write creates it again, and
  `time_series_site_from_feed` (a `BEFORE INSERT` trigger, firing before the
  two checks) sets its site from the feed's `config.unit.nodeId`, so the unit's
  rain never quietly becomes the catchment's. Only a new series: a merge's
  upsert fires `BEFORE INSERT` triggers on an existing row too, which keeps
  its site. The ingest first refuses (in its own words, `feeds/unitFeed.ts`)
  a unit feed whose unit has left the model or is no longer a farm, so the
  site check never fails a fetch with database text.
- **Carried** by a copy, the project document and an import, moved to the
  unit's new id; a unit rain series whose unit has left the model, or is no
  longer a land unit (a farm the editor made a gauge), is **left out** of a
  copy and of the export (with no site it would become the catchment's rain).
  An import refuses rain sited at a gauge or a user; a farm with no area keeps
  its rain, as a restore does (the run leaves it out and says so), so the
  download of a unit whose area was later typed to 0 imports back. Likewise a
  flow record whose gauge is no longer a gauge above the outlet (made a farm
  or the outlet) goes in the export as the outlet's, as one whose gauge left
  the model does, since the import refuses such a site. A restore puts it back at its unit, and is refused (`409
  site_gone`) while that node is no longer a land unit.
- **The unit's MAP**: `node.map_mm` (1–12 000 mm, NULL = none) and
  `node.map_source` (1–600 characters, not blank), with
  `node_map_mm_needs_source` (a MAP needs its source; the engine's
  `mapMmError`). The model store writes the source only with a MAP. NULL on
  every existing row, so every stored model runs as before. Besides `PUT
  /model`, `POST /map/unit-map` writes both from a MAP grid (a `model_put`
  revision; [maps.md § MAP for each unit](./maps.md#map-for-each-unit)).
  `node.map_polygon` (273, issue #646 F7): the polygon `POST /map/unit-map`
  took the MAP over, `{ featureId, updatedAt, areaM2, geomHash }` as it
  stood (`geomHash`, the outline's hash, since followups F7; the stamps of
  `crop_area_land_cover.polygons` and `evaporation_accepted.boundary` carry
  it too, and one without it is read by its area; maps.md § Checks); the
  model store clears it when a save changes the MAP or its source (a typed
  MAP is over no polygon), and nothing else writes it. NULL = unknown or
  typed.
- Both functions are `SECURITY INVOKER` with a pinned `search_path`: they read
  `node` and `data_feed` under the writer's RLS, and whoever may write a
  project's series may read both. No new table, grant, policy or foreign key.

### Rainfall stations (239_rain_stations.sql)

A **rainfall station** (issue #553) is a catchment rain series:
`kind = 'rain_catchment_mm'` with no site (`site_node_id IS NULL`). A project
may have several, told apart by `name`. Each carries its own MAP and,
optionally, where it is (engine `SeriesMeta.station`, `RainStationMeta {
mapMm, mapSource, lat, lon }`):

- **`station_map_mm`** (1–12 000 mm, the engine's `MAP_MM_MIN` /
  `MAP_MM_MAX`; NULL = none) and **`station_map_source`** (1–600
  characters, not blank), with `time_series_station_map_needs_source` (a MAP
  needs its source; the engine's `mapMmError`), as `node.map_mm` /
  `map_source` above.
- **`station_lat`** (−90..90) and **`station_lon`** (−180..180), WGS84
  degrees, both or neither (`time_series_station_lat_lon_together`); NULL =
  not known.
- **Only a station has them** (`time_series_station_only`): every station
  column is NULL unless the row is `rain_catchment_mm` with no site. A
  unit's own gauge (209) has none, and a station can't be sited or change
  kind while it keeps them.
- **The gauge MAP moves onto the station.** The station's MAP replaces
  `settings.unitRain.gaugeMapMm` / `gaugeMapSource`. 239 copied each
  project's stored pair onto the station a run reads, the first
  `rain_catchment_mm` by the name's bytes among the series with no site
  ([Which series a run reads](#which-series-a-run-reads)), when the engine
  would use it (`mapMmError` passes), whatever the mode; a project with no
  such series copied nothing. Only `project.settings` was read: a scenario
  can't set `unitRain`, and runs and model revisions keep the settings they
  were made with. The settings JSON was left as it is (expand only); a later
  migration drops the two keys once nothing reads them.
- **Kept by a series revision** (`series_revision.station_map_mm`,
  `station_map_source`, `station_lat`, `station_lon`, as 085 keeps the site
  and 107 the source): `recordSeriesRevision` writes them from the row as it
  stands before the change, and a restore (or the undo of one) puts them
  back with the values, `null` included, clearing a station's details before
  a site comes back. A revision has its series' kind and site, so details
  only ever come back onto a catchment rain series with no site. 239 gave the
  revisions of each station it filled the copied MAP, so restoring values
  kept before it doesn't drop the station; a deleted series' older
  revisions stay NULL.
- Columns on `time_series` and `series_revision`: their row-level policies
  (the viewer and editor ones, 039's API-key ones), `time_series`'s
  same-project triggers and 001's and 030's table grants to `water_app` cover
  them (`series_revision` stays append-only). No new table, function, policy
  or foreign key. Tested by `series/stationMigration.db.test.ts` (the CHECKs
  both ways, RLS, and the copy, run on a seeded transaction and rolled back)
  and `series/station.db.test.ts` (the API, the run builder, and a restore
  after a delete and after a replace).
- **Named by its series id.** `settings.rainStations` (engine ≥ 1.91.0,
  [api.md § Projects](./api.md)) names a station by its `time_series.id`, so
  everything that makes new ids carries the setting along: a project copy
  maps each station to the copy's series of the same kind and name; the
  project document gives each station its `id` when the setting is present,
  and an import gives the series fresh ids and the setting follows; a
  restore of a deleted series brings it back under its own id while no
  series holds it (`series/replace.ts` `reuseId`). A deleted station the
  setting names doesn't block other saves or the run (the engine warns): a
  save is checked only for the stations and units it names that the stored
  setting doesn't (`checkRainStations`'s `stored`), since the Settings form
  sends the whole setting with every save (issue #553 round 3). A save that
  names it anew (one where the stored setting didn't) is refused. An
  assignment's patching priority (`units[id].patch`, `catchment.patch`,
  engine ≥ 1.105.0, issue #612) names stations too, and is carried and
  checked the same way. **No SQL migration**: an assignment without `patch`
  is the default chain `[CHIRPS]`, which the engine applies when it
  resolves the setting (`resolvePatch`), so every stored setting, and every
  stored run's `model_run.inputs`, model revision and snapshot, reads as
  before in meaning.
- **Every setting that names a series by id** (issue #611, engine ≥
  1.102.0) is carried along the same way: `settings.rainStations.unreliable`
  (any rain record's, not only a station's), `settings.flowMissing` (a flow
  record's missing periods) and the series in each `settings.checksKept`
  item id. A copy maps every series the settings name to the copy's of the
  same kind and name (`projects/flowMissingSettings.ts`
  `remapSettingSeriesIds`, after the series are copied); the project
  document gives every such series its `id` (and every station, as before),
  and an import follows the fresh ids. A save is refused when it names anew
  a series that isn't a flow record of the project (`flowMissing`,
  `checkFlowMissing`) or a rain record of it (`unreliable`: a catchment rain
  series at any site or the alternative gauge, `checkRainStations`). A run
  matches the ids through `DailySeries.seriesId`: `loadLiveInput` sets it on
  every series it reads and the run's snapshot keeps it
  (`model_run.inputs.series[key].seriesId`), so `loadRunInput`, a scenario
  on the run and an evidence pack's bundle apply the same periods; a run
  stored before has none, and matches nothing.
- **What a run reads.** Only when `settings.rainStations` assigns a station
  to the catchment or a unit (`runs/stationInput.ts`): every station's
  record under `rain_station_mm#<series id>` and its name, MAP, source and
  place in `ModelInput.stations` (`isCatchmentGauge` on the one read as
  `rain_catchment_mm`), and, for a station an assignment reads (its main
  station, the correcting one or a patch station) that has coordinates, the
  CHIRPS of the 0.05° cell holding it from the shared cell
  cache (208) as `rain_chirps_station_mm#<series id>`, in the CHIRPS v3
  product of the series the run itself reads for the area it corrects (the
  first unit it corrects, by node id, whose own CHIRPS is v3, else the
  catchment's `rain_chirps_mm` when it corrects the catchment, else `rnl`;
  [§ Which series a run reads](#which-series-a-run-reads)). Never a feed's
  product on its own: a feed whose series sorts after the record runs read
  (issue #561) isn't what the factors correct. Nothing fetches a station's cell on its own: the cache holds it
  when a feed of any project covers it (a boundary or unit feed). The cell
  feeds the station's record checks; without it they read the CHIRPS of the
  unit it stands in (`rainStations.sites`), else the catchment's. Since
  engine 1.105.0 (issue #612) the pairing that corrects an area's CHIRPS
  reads the area's own CHIRPS, never the station's cell. A station's record
  names its series in `run_input_series.series_id` (241_station_input_series:
  `run_input_series_series_kind` takes `rain_station_mm#<id>` naming that
  very `rain_catchment_mm` series), so a manual run is a person accepting
  every station it read, as the API-key ingest hold reads it
  (`series/hold.ts` step 2, not only the one also read as
  `rain_catchment_mm`), and a station's download shows the run that read it
  (preferring the `rain_catchment_mm` key, whose columns it has). The CHIRPS
  at a station's cell is no series and names none. Tested by
  `runs/stations.db.test.ts`.

**Run output volume.** Each run stores tens to a couple of hundred output arrays
(nodes × keys, 8 bytes a day each before compression), so a multi-decade run is a few
MB to a few tens of MB. The engine is deterministic, so a run saved since
migration 021 can be recomputed from its `inputs` snapshot plus its stored
input series (`loadRunInput`, see **Stored run inputs** below) on the same
`engine_version`.

- **Cap per project.** Each new run deletes the project's oldest runs beyond
  `RUNS_KEPT_PER_PROJECT` (default **20**; unset or invalid → 20), with their
  `run_series` (cascade). It runs in the same transaction as the new run, as
  the signed-in editor, so RLS applies. Trims run one at a time per project
  (a transaction-scoped advisory lock, as the pin limit's trigger takes), so
  two runs saved at the same moment can't each trim before the other commits
  and leave the project over the cap. `POST …/runs` returns the removed ids
  (`removedRunIds`). A **kept** run is never trimmed and doesn't count
  against the cap: one an editor **pinned** (see **Pinned runs** below), one
  the evidence history names (current or past nomination, see **Evidence
  nomination** below), or one something **cites** (`model_run_cited`, see
  **Cited runs** below): a publication in the history cites its run
  ([Publications](#publications-022_publicationsql)), and a scenario its base
  ([Scenarios](#scenarios-024_scenariossql)). All of them go through
  one exemption, `RUN_KEPT_SQL` in `backend/src/runs/execute.ts`, which
  `trimRuns` and the `DELETE` route share. It is the database's own
  `app_run_kept(run)` (045), which the application trims use too, so the API
  and the database can't disagree about a run (issue #77). So a project holds at most 20
  unpinned, unnominated, uncited runs, plus at most 10 pinned, plus the runs
  its (at most 50) nominations name, plus the cited ones (the runs its at most
  12 publications hold among them). A trimmed run's stored inputs go with it
  (see **Stored run inputs**).
- **Each trigger is capped apart** (`model_run.trigger`, 042_auto_rerun.sql:
  `manual`, the default and every existing row; `auto`, the debounced re-run
  after new data, WP-2.11; `forecast`, a forecast run, WP-2.12). The 20 above
  count `manual` runs only; of the unkept runs of each automatic trigger only
  the newest is kept (`AUTOMATIC_RUNS_KEPT`, 1). So a project with a daily
  feed holds at most 20 manual runs, 1 auto run, 1 forecast run, and the kept ones (a pinned,
  nominated, published or scenario-cited auto run is kept like any other),
  and an auto run never pushes a person's run out. Scenario runs and imports
  are `manual`.
- **Output keys: none trimmed, on measurement.** On the local examples,
  TOAST compression already shrinks the constant or mostly-zero series
  (`transfer`, `is_summer`, catchment `ewr`, `deficit` on well-supplied farms)
  to a few hundred bytes to a few KB per run, against 30–60 KB for the
  high-entropy ones (`outflow`, `runoff`, `spill`, `inflow_upstream`). Every
  high-entropy key is charted or exported, so dropping keys would save little
  and change the API. If space ever matters, `real` (float4) outputs or a
  lower cap are the levers.
- **Working columns (engine ≥ 0.12.0).** Each farm also stores its 11
  intermediate columns (gross demand, effective rain, K–P, S, T and the
  balance check V; engine ≥ 0.14.0 adds a 12th, `soil_water`; [model.md §2.7](./model.md#27-farm-balance-one-sheet-per-element)),
  so a day can be checked by hand from the export. On the two-farm e2e
  catchment (120 days) they added 52 % to the run's `run_series` bytes
  (21.6 KB on 41.3 KB); expect roughly that share on a long run, since most of
  them are high-entropy. The alternative, recomputing them at export time from
  the input snapshot, would need the input series the snapshot doesn't keep,
  and would be a second implementation to keep in step with the engine.

**Run input snapshots.** `model_run.inputs` holds the settings and model data
the run used (a checkpoint; the continuous record between runs is
`model_revision`, § Change history and audit log). Input *series* values are not copied into it (they are large):
for each series kind the snapshot keeps `{ startDate, length, valuesSha256 }`,
where `valuesSha256` is the SHA-256 hex of `JSON.stringify(values)` (engine
`seriesDigest`, hashed by `backend/src/runs/execute.ts` `seriesHash`; it lives
in the `inputs` jsonb). Runs stored before it have no hash. Since migration
020 the values themselves are kept once per distinct content, keyed by that
same hash (see **Stored run inputs** below), so re-uploading a series no
longer stops an older run being recomputed; a run saved before 020 still
can't be. `GET /compare/runs` returns the whole snapshot, and
`GET …/runs/:runId` its `settings`. A forecast run's snapshot also holds
`forecastRainSource` (`chirps_gefs` | `other`, `runs/execute.ts`
`forecastRainSource`): `chirps_gefs` only when the forecast series'
`feed_id` is a CHIRPS-GEFS feed and its `feed_days` cover every day from
the first forecast day to the series' end (031_feed_days), read when the
run is made; the report's forecast line credits CHIRPS-GEFS only then
(`ecmwf_ens` likewise for an ECMWF ENS feed, issue #604 R4-E). Beside it,
`forecastRainEcmwf: true` (`runs/execute.ts` `forecastRainEcmwf`) when any
forecast day is still an ECMWF ENS feed's (its `feed_days` overlap the
forecast days), even with a day edited by hand: not a model input, only
the flag ECMWF's CC BY credit reads (engine `runRainCredits`: the report,
the CSVs, the workbook and an evidence pack's bundle).
Any run may also hold `et0Products` (`agera5_et0`, `power_et0`; issue #604
R5-E, `runs/execute.ts` `et0FeedDays` and `runEt0Products`): the reference ET
products whose values GR4J read on some run day, from the `agera5_et0`
feed's `feed_days` in the `evap_et0_mm` series (read with the input) within
the run's `summary.et0Daily` first..last, by the product recorded for each
day (`feed_agera5_days` / `feed_power_days`, 292, [§ Feed days](#feed-days-031_feed_dayssql);
both for a day with none recorded); a
scenario run takes its base run's when it read the series too. Like
`forecastRainEcmwf`, only the credits read it (engine `runRainCredits`).
The engine reads `forecastRainSource` too (§2.4h's forecast days), so a reproduction, a
scenario on the run and an evidence pack's re-run carry it. A
run of a project with two or more CHIRPS series at the outlet or at a land
unit also holds `seriesChoice` (engine ≥ 1.90.0, issue #561, `runs/execute.ts`
`chirpsSeriesChoice`): for the outlet (`rain_chirps_mm`) and each such unit
(`unitChirps`, by node id), the name of the one it read and the others'
names with their first and last day with a value. Only a run warning reads it; a
reproduction, a scenario run on the run and an evidence pack's re-run carry
it, so they warn alike. A run under `settings.rainStations` (engine ≥ 1.91.0,
issue #553) holds `stations`, the input's `ModelInput.stations` (each
station's name, MAP and source, place, and `isCatchmentGauge`): the station
forcing reads the MAPs, so a reproduction, a scenario run, an uncertainty
member and an evidence pack's re-run carry it, and "what changed" lists a
station's MAP or place changing. The compare "what changed" list (engine `diffInputs`, see
[run-comparison.md](./run-comparison.md)) sees a series being extended or
trimmed, and values edited within the same dates when both runs carry a hash.
The same hash could later drive an "inputs changed since this run" flag.

**Run notes (007_run_notes.sql).** A run is evidence, so it is immutable
except for one column: `model_run.notes` (text, `''` = none, at most 4 000
characters by `CHECK`), the modeller's written explanation, e.g. why a WR2012
*query* or *not usable* flag stands. `notes_updated_at` / `notes_updated_by`
(→ `app_user`, `ON DELETE SET NULL`, indexed) record the last change; the
`model_run_stamp_notes` BEFORE UPDATE trigger sets them whenever `notes`
changes and restores them on any other update, so the stamp can't be forged.
Immutability is enforced by privilege, not just by the API: `water_app` has
**no table-level `UPDATE` on `model_run`**, only `GRANT UPDATE (notes)`, so an
`UPDATE` naming any other column fails with `insufficient_privilege` whoever
runs it. The `model_run_update` policy (re-created in 007 with the same
editor-on-both-sides rule) limits even that to editors and owners; a viewer's
`UPDATE` matches no row. `PATCH /projects/:id/runs/:runId` is the only writer
([api.md](./api.md#runs)); the catalogue test pins `model_run`'s updatable
columns to exactly `notes` and `pinned` (below).

**Run stamps (077_run_stamp.sql).** `model_run.stamp` (`bytea`, 32 bytes, or
NULL) is the backend's HMAC over `app_run_digest(id)`, the canonical digest
of the run's inputs snapshot, summary, stored input series and output
series, written once by `app_set_run_stamp` in the storing transaction
(`storeRun`); `water_app` has no `UPDATE` on it. Since 304 the digest
`storeRun` signs is `app_run_signing_digest(run, node ids, keys, sha256s)`:
the same canonical digest (`app_run_digest_from`, which `app_run_digest_body`
now calls too) with each output series' hash given by the backend, of the
binary parameter it sent, instead of re-hashing ~7 million stored values
(0.3 s). It answers only for the caller's own unstamped run made in this
transaction, and only when every stored series has exactly one well-formed
hash; else NULL, and `storeRun` throws. NULL (a run from before
077, or one inserted past the API) and a stamp that no longer matches the
rows both read as unverified: such a run can't be signed off, and an
application with one can't be decided
([security.md § Run stamps](./security.md#run-stamps)).

**Pinned runs (015_run_pinned.sql).** `model_run.pinned` (boolean, default
`false`) keeps a run, typically a baseline, past the storage cap: `trimRuns`
skips it and it doesn't count against `RUNS_KEPT_PER_PROJECT`, and
`DELETE …/runs/:runId` answers `409` until it is unpinned. It is the second
column `water_app` may update (`GRANT UPDATE (pinned)`, next to `notes`); the
`model_run_update` policy is unchanged, so only editors and owners can pin
and a viewer's `UPDATE` matches no row. **Ceiling: 10 pinned runs per
project** (a **cited** run's pin doesn't count, since 024: it is kept anyway,
and unpinning it is refused with `409 this run is cited by …`), so storage stays bounded (a long run is up to a few tens of MB, so
10 pins add at most half the cap again). The `model_run_pin_limit` BEFORE
UPDATE OF `pinned` trigger (`SECURITY DEFINER`, `search_path` pinned) refuses
an 11th pin with `check_violation`, under a per-project advisory lock so two
pins can't race past it; the API checks first and answers `409` with the
reason. `PINNED_RUNS_PER_PROJECT_MAX` in `backend/src/runs/execute.ts` holds
the same number. Pinning doesn't touch the note's stamp. A partial index
(`model_run_pinned_idx`, `WHERE pinned`) keeps counting a project's pins
cheap. `pinned` is on every run's metadata (`RunMeta`), so a feature that needs
a kept base run (scenarios, issue #18) can read it from the run list.

**Forecast runs (`trigger = 'forecast'`, 042_auto_rerun.sql, WP-2.12,
[model.md §2.4f](./model.md#24f-forecast-mode-engine--0370-roadmap-wp-212)).** Capped like
any automatic trigger (above): the newest unkept forecast run replaces the
one before. A forecast run's input snapshot holds the forecast tail; every
other run's doesn't (the backend stores the input it ran on, cut at the
tail).

**Evidence nomination (010_run_nomination.sql).** Which run, and so which
runoff model, the project stands behind as evidence, so an applicant can't
pick whichever model is kindest after the fact (the licensing assessor's
concern, [followups.md](./followups.md), roadmap WP-3.1 "cited runs").
`run_nomination` is an **append-only history**, one row per nomination:
`project_id`, `run_id` (→ `model_run`), `runoff_model` and `engine_version`
(copied from the run), `reason` (required, trimmed, at most 2 000 characters
by `CHECK`), `nominated_by` (→ `app_user`) and `nominated_at`. The newest row
(by `nominated_at`, unique per project) is the **current** nomination; every
older row is kept, so the history reads "nominated A on …, then replaced by
B on … because …". A run can be nominated again later (A, B, A).
**Withdrawals** (098_nomination_withdrawal) are rows too: `run_id`,
`runoff_model` and `engine_version` all `NULL` (a `CHECK` keeps them
together) and a required `reason`. After one, the project has no current
evidence run until a run is nominated again; the withdrawn run reads as past
evidence ("…, then withdrawn on … because …") and stays kept.
`run_nomination_stamp` allows a withdrawal only while a run is nominated (the
newest row has one), clears any model columns it names, and stamps who and
when; the 50-row cap counts it. `project_evidence_guard` (035) is unchanged:
any row keeps the project, withdrawn or not.

- **Append-only by privilege.** `water_app` has `SELECT` and `INSERT` only: no
  `UPDATE`, `DELETE` or `TRUNCATE`, and the table has no update or delete
  policy. The catalogue test pins this (`APPEND_ONLY`).
- **Unforgeable stamps.** The `run_nomination_stamp` BEFORE INSERT trigger
  (`SECURITY DEFINER`, `search_path` pinned) sets `nominated_by` from
  `app.current_user_id`, `nominated_at` from `clock_timestamp()`, and
  `runoff_model` / `engine_version` from the run itself, whatever the `INSERT`
  says. Runs are immutable except `notes`, so the copy can't drift.
- **Rules the trigger enforces** (the API checks them first for a clear `409`):
  the run belongs to the same project (`foreign_key_violation`); it is not a
  scenario run, live or of a deleted scenario (`from_scenario`, 188), nor a
  forecast run (188); it is not a
  legacy-model run (a stored run from before engine 1.0.0), which is
  workbook comparison only (audit H1); it is not
  already the current nomination; the project has fewer than **50**
  nominations. The trigger takes a per-project advisory lock, so two
  nominations can't race past these checks or share a timestamp.
- **RLS:** viewers read, editors and owners insert (`run_nomination_select`,
  `run_nomination_insert`).
- **A nominated run is kept for good**, current or past. The foreign key is
  `NO ACTION`, so deleting the run fails (`DELETE …/runs/:runId` answers `409`
  first); `trimRuns` skips it, and it does not count against
  `RUNS_KEPT_PER_PROJECT` (the cap keeps the newest 20 runs that are neither
  nominated nor pinned). The 50-nomination limit bounds how many runs can be
  kept this way. (`NO ACTION` rather than `RESTRICT`, checked at the end of
  the statement, is what would let a project delete cascade to both tables;
  the guard below refuses that delete first.)
- **A project with a nomination is kept for good** (issue #43,
  035_project_evidence_guard.sql). The `project_evidence_guard` BEFORE DELETE
  trigger on `project` (`SECURITY DEFINER`, `search_path` pinned) raises
  `restrict_violation` when the project has **any** `run_nomination` row,
  whoever deletes and however (the route, direct SQL as `water_app`, the
  schema owner, a cascade). `DELETE /projects/:id` answers `409` first,
  naming the current evidence run. **Current or past:** the conservative
  reading, and the only one the data model allows: the history is
  append-only, so a project that has nominated always has a current
  nomination (its newest row), and "any row" also stays right if a
  withdrawal is ever added, since a withdrawn nomination is still history.
  There is no un-nominate; a nomination can only be replaced. Cascades into
  `project`: none. `project.team_id` is `ON DELETE SET NULL` (deleting a team
  keeps its projects) and `project.created_by` is `ON DELETE SET NULL`
  (138: an account's deletion keeps the project, its maker cleared). The
  operator's out-of-band removal is in
  [security.md](./security.md) § Authorization, "Tamper evidence".
- `nominated_by` is `ON DELETE SET NULL` (138), the same as
  `model_run.created_by`: deleting the account keeps the history, with who
  nominated cleared (never reassigned, never cascaded away).
- Migration 009 was reserved for pinned runs (issue #7), which landed as
  015 instead. 009 is an unused gap; the runner applies every unapplied file
  in name order, so the gap is harmless.

**Uncertainty bands (014_run_uncertainty.sql).** One row per ensemble a
run's editor starts ([model.md §2.10e](./model.md#210e-uncertainty-bands-engine--0260-issue-4-phase-9)):
`project_id`, `run_id` (→ `model_run`, cascade), `baseline_id` (→ another
`run_uncertainty` row, cascade; set for a **paired** band, which re-runs that
baseline's kept members on this run), `runoff_model`, `engine_version`,
`method` (`lhs`), `seed`, `members`, `options jsonb` (the resolved options:
dimensions, rain sources, records, the acceptance **thresholds**), `status`
(`started` → `complete`), and on completion `accepted`, `summary jsonb` (the
bands, coverage, notes and decision rule) and `result jsonb` (the header, the
kept members' parameters and outputs, every member's scores and verdict, the
coverage), `created_by`, `created_at`, `completed_at`. A CHECK ties the four
completion columns to `status`. Indexes cover every foreign key, `run_id`
leading `(run_id, created_at DESC)`. A 300-member result is ~200–300 KB.

Un-cherry-pickable by privilege (the licensing assessor's concern, issue #15):

- **The database draws the seed.** The `run_uncertainty_start` BEFORE INSERT
  trigger (`SECURITY DEFINER`, `search_path` pinned) sets `seed` (and
  `options.seed`) itself, stamps `created_by` / `created_at` from the session,
  forces `status = 'started'` and empty results, checks the run (and a
  baseline) belong to the project, and caps a run at **50** starts under a
  per-run advisory lock. A paired row copies its baseline's options, seed,
  members, method and model, and needs a complete, unpaired baseline of
  another run.
- **Every start is kept.** `water_app` has `SELECT`, `INSERT`, and `UPDATE` of
  `status`, `accepted`, `summary`, `result`, `completed_at` only; no `DELETE`
  and no delete policy (the catalogue test's `COLUMN_ONLY_UPDATE` and
  `NO_DELETE`). An ensemble started and never completed stays, visibly
  abandoned.
- **Completed once.** The update policy only sees `started` rows, and the
  `run_uncertainty_complete` trigger lets only whoever started a row complete
  it, only to `complete`, stamping `completed_at`. Options and thresholds are
  outside the column grant.
- Rows go only with their run (a nominated run can't be deleted) or project.
- **RLS:** viewers read; editors insert and complete (`run_uncertainty_select`,
  `_insert`, `_update`).

**Flow gap filling lives in `project.settings`** too (`settings.flowGapFill`,
engine ≥ 1.23.0, issue #66; no table or migration): a spec per observed record
and the switch that lets statistics read filled days ([model.md §2.10i](./model.md)).
Filled values are derived in each run and never written to `time_series`, so
turning it off undoes it; the run's own columns carry the filled days.

**The drought restriction rule lives in `project.settings`** too
(`settings.droughtRestriction`, engine ≥ 1.54.0, WP-3.8; no table, column or
migration): review and lift dates and up to six levels, each a storage
threshold and a % cut per part of demand ([model.md §2.7i](./model.md)).
One rule per project (the dams and units it reads are listed in it, not a
column on the node), so no same-project trigger or RLS policy of its own: it is read and written with
the project's settings, under the project's policies. A patch replaces it
whole; `null` or absent is off. A model input: runs snapshot it with their
settings, and the run comparison and the settings history show changes.
WP-3.8's design sketched a nullable `node.restriction jsonb` column; the
rule's node ids (`damNodeIds`, `nodeIds`, the EWR trigger's site, engine ≥
1.54.0) live in the one rule instead, so a per-node rule needs no column:
a project copy moves them to the copy's node ids (`remapSettingNodeIds`),
and ids a model change removed are left out by the run with a warning.

**Calibration provenance lives in `project.settings`** (no table, column or
migration; issue #4). `settings.calibrationExclusions` is the list of periods
left out of every calibration score, each a whole water year or a date range
with a required reason. `settings.qualityFlags` (engine ≥ 1.22.0, CR-18/19)
holds each calibration record's gauged range (highest and lowest field
gauging with a source) and how automatic calibration treats extrapolated,
suspect and infilled days, and from engine 1.90.0 (issue #557) its
`lowFlowPeriods`, date ranges in which only a record's flows at or below a
threshold are valid; still no migration (model.md §2.10h). `settings.flowMissing`
(engine ≥ 1.102.0, issue #611) is one flow record's periods treated as
missing, `{ <series id>: [period, …] }` in the exclusions' shape, at most 100
a record and 50 records, replaced whole by a save; `settings.checksKept` the
data-check items kept as recorded (`<check>:<series id>:<start>:<end>`, at
most 300), of which a flow record's kept outliers and flat stretches are
scored by the fit (model.md §2.10h). `settings.warningsKept` (issue #611)
is the run warnings and problems from elsewhere kept (accepted) on the
Warnings page, `[{ id, note }]`, the id `run:<code or text>:<hash>` or
`problem:<source>:…` (`checkItems.ts` `WARNING_KEPT_ID`, at most 200
characters), the note optional (at most 500), at most 300 entries, replaced
whole by a save and read by no run; a kept `problem:data:<series id>` (a
record behind) follows its series' fresh id in a copy or an imported
project document, as `flowMissing` and `checksKept` do
(`flowMissingSettings.ts remapSettingSeriesIds`). All three are absent until set, and none
needs a migration. `settings.calibrationRules` (engine ≥ 1.25.0,
issue #153) is automated calibration's pre-declared rule set with its
server-kept revision and the hydrologist's sign-off; no migration either
(model.md §2.10j). `settings.evidenceUncertaintyRule` (issue #71) is the
uncertainty rule the project declares for its licensing evidence: members,
bounds, pan-coefficient shift and acceptance thresholds, which an evidence
report's cited ensemble must match exactly (engine `DeclaredUncertaintyRule`,
checked by `declaredRuleError`; model.md §2.10e). A patch replaces it whole;
`null` withdraws it, and absent means not declared. It is not a model input:
it changes no result, but a run snapshots it, so the settings diff and the
history show who declared it and when. No migration. `settings.fitRecord` is the record of the automatic fit
whose parameters Apply wrote: objective, seed, budget, window, exclusions, the
in-sample and validation scores, notes, engine version and time (and, for a
fit automated calibration picked, `auto`: the rules it ran under and every
fit it tried), and the pan
coefficient / A-pan evaporation and (engine ≥ 0.31.0) GR4J's PE input,
`forcing.pe`, it ran under (`forcing`, since it is held
fixed and never calibrated — a fit is only valid for the forcing it was
fitted under) ([model.md §2.10b](./model.md)). The backend recomputes its `editedParams` on
every settings save (`patchSettings` in `backend/src/projects/settings.ts`) and
again when a run snapshots the settings (`executeRun`), so each
`model_run.inputs.settings` carries the fit record as it stood for that run's
parameters, marked when they were edited by hand after the fit. Both keys ride
the existing `project` and `model_run` RLS (viewer reads, editor writes), so
they add no policy. They are small: a fit record is a few KB. A fit record
of the legacy runoff model was cleared by migration 064 (engine 1.0.0), and
`mergeSettings` drops one on read.

### Change history and audit log (030_history.sql)

Roadmap WP-2.4, issue #28: "who changed which parameter, when, and why did
the result change?", and put back any earlier version.

- **`model_revision`**: one row per save of the model or the settings, at
  the **document** level, written in the same transaction by the route that
  saves (not by row triggers: `saveModel` rewrites every node and crop area,
  so a trigger would log hundreds of meaningless changes per save). It holds
  `source` (`model_put`, `settings_patch`, `restore`, `import`, `copy`,
  `baseline`), the optional `reason` (≤ 500, from the save bar), `snapshot`
  `{ settings, model }` (the shape of `model_run.inputs` without series),
  `changes` (the engine's `diffInputs` lines against the previous revision),
  `node_ids` (for the farm filter), and `restored_from` / `restored_from_run`
  (each must be the same project's revision or run when written:
  `model_revision_same_project`, 069).
  The compare page credits each line of its input diff to the revision
  between the two runs that set it (issue #42, `history/attribute.ts`;
  [api.md § Compare runs](./api.md#compare-runs)).
  A save whose snapshot is unchanged writes nothing; a reorder is recorded,
  with a line saying it only changed the order. A **`baseline`** row stores
  the state before the first change to a project that predates history, so
  that state can be restored too.
- **`series_revision`**: a series' previous values, written *before* a
  replace, a delete or a merge from the UI (not for feed or key merges,
  which are append-mostly: they get an audit event only). `series_id` is a
  plain uuid, not a foreign key, so a deleted series can still be restored by
  its old id; `unit` is kept with it. **Retention**: the newest 5 per
  (project, kind, name) and nothing older than 180 days, trimmed by a
  `SECURITY DEFINER` trigger on insert. `product` / `product_version` (032)
  keep the series' label with its values, so a restore puts it back, and
  `site_node_id` (085) a flow record's gauge (§ Gauge records).
  `reason` is `replace`, `delete`, `manual_merge`, or `feed_replace` (032: the
  values a data feed replaced under an owner's confirmation).
- **`audit_event`**: append-only access, data and publication events, with
  `actor_user_id` (must be the caller), `actor_label` (the display name then,
  or `API key “<name>”`), `kind`, `subject jsonb`, `change_set`, and
  `actor_api_key_id` (→ `api_key` SET NULL, 039: the key that acted, with
  `actor_user_id` NULL; see [§ API keys](#api-keys-039_api_keyssql)). Kinds recorded: `member.added/removed/role`
  (an accepted invite logs `member.added` in `app_accept_invites`),
  `farmer.linked/unlinked` (including unlinks a model save, a member leaving
  or a restore causes, and a farmer invite's links, cause `invite`, logged
  in `app_accept_invites`), `invite.sent/revoked/declined` (email masked
  `j•••@domain`; a farmer invite adds its number of `farms`; no "was mailed"
  flag, which would say whether the address has an account; `declined`,
  109, has no actor, so the owner never learns who declined),
  `publication.published/notice_changed` (the season decision log, issue
  #119, `publish/decision.ts`: `published` holds the publication and run
  ids, the run's `engineVersion`, `runoffModel` and `inputsSha256` (SHA-256
  of `model_run.inputs::text`, the hash `app_run_digest` folds in, 077), the
  `window` (`runStart`, `dataUntil`, `season` and `last30` from/to), the
  whole notice (`restriction` level, % and `notice` text in every language,
  `nextExpectedOn`, the modeller's `note`), the number of `farms`, `perFarm`
  (each farm's own figures as its farm history reads them: id, name,
  `dataUntil`, season demand, supply, fraction and short days, `damPct`,
  the model's headline and band; never the even share) and `auto` for an
  auto run published by itself; `notice_changed` holds the ids, the
  `fields` sent and the whole notice as it then stands. So the record of
  what was announced, and from which figures, outlives the 12 publications
  `run_publication` keeps and the run itself; events from before it hold
  only the level, % and farm count; `GET …/restriction-log` lists them as
  the Restriction log, `publish/restrictionLog.ts`), `outlook.published/unpublished`
  (106, issue #53 R5: the publication and outlook ids, the level, the
  season and the number of farms), `share_link.created/revoked`,
  `series.created/replaced/merged/deleted` (day range, `valuesSha256`, days
  changed; a replace that changed the series' product or version adds
  `provenance: { from, to }`), `series.labelled` (032: a label changed by
  PATCH, `provenance: { from, to }`), `series.site_changed` (084: a flow
  record moved to a gauge or back to the outlet, `site: { from, to }`),
  `series.renamed` (issue #556: a series renamed by PATCH, `rename: { from,
  to }`, `name` the new one),
  `series.held` (WP-2.16: an API key's
  pushed days the data-quality rules flag, with `negative`, `outlier`, up to
  5 `examples` and the `source` label; automatic runs wait until a person
  runs the model, `series/hold.ts`), `run.created/changed/deleted/trimmed`
  (a run of an application not yet decided: `application: true` in place
  of its label, which is the application's name by default), `feed.configured`,
  `feed.failed` (only the first failure after a success), `project.changed`,
  `report_schedule.configured`, `scenario.created/changed/deleted`, the
  application workflow's `scenario.submitted/withdrawn/reopened/decided/shared/unshared`
  (045; an application's events carry `application: true` and no name until
  it is decided; since 163 `scenario.decided` also carries the `authority`
  and `decisionDate`, and since 227 with a licence issued `granted`,
  `as_applied` or `changed`, and `grantedOpsSha256`), `scenario.appeal_recorded`
  (228: what followed a decision: `eventId`, `kind`, `forum`, `eventDate`, a
  variation's `opsSha256`; never its note), `member.authority` (163: an owner marked or unmarked
  a member as acting for the responsible authority, `actsForAuthority`;
  none since 229), the `authority.*` events (229, written by the database's
  `authority_delegate_audit`, never by `recordAudit`, `{ userId,
  displayName, via?, reference?, wasConfirmed? }`): `authority.proposed`,
  `authority.confirmed` (`via`: `member`, or `operator` with the
  authority's letter as `reference`, actor "Operator"), `authority.withdrawn`,
  `authority.declined` (the authority refused a proposal),
  `authority.removed`, `authority.lapsed` (no longer an editor) and
  `authority.grandfathered` (a 163 flag carried over, its actor the owner
  who ticked it),
  `publication.endorsed` (163: `publicationId`, `runId`, `note`),
  `member.specialist` (167: an owner appointed or ended a party's
  specialist, `specialist`, `party`), `registration.checked` (167: a
  member's registration check recorded: body, number, outcome, the checking
  organisation), `registration.requirement` (167: the owner's switch,
  `required`), `scenario.participation_exported` (166: the reg 19 record
  downloaded: `format`, how many `comments` and `emails`, no name),
  `application.question_asked` / `application.question_answered`
  (164: "Ask the assessors why": the application's and the question's ids,
  the op indexes and the rules' kinds, never the line, the real words or
  the answer),
  `note.deleted` (a note hidden by its author or an editor: its target, the
  author's name and id (048) and whether it was their own, never the body),
  `signoff.created` (036: the sign-off's id, run, signer's typed name and
  registration, statement version and hash; since 167 its `kind`),
  `calibration_rules.signed_off` / `calibration_rules.sign_off_withdrawn`
  (issue #153: the rules' revision and, when signed, the signer's typed name;
  the actor is the signing account),
  `settings.allocation_mode_reset` (213, issue #507: a stored baseline that
  capped or fully allocated was moved to compare only, `{ from, to }`; no
  actor, written by the migration),
  `settings.flow_share_reset` (266, issue #616: a project's flow-share
  method and its units' High-MAP, Low-MAP and manual shares before they
  were retired, `{ method, hiLoSplit, units: [{ id, name, areaHiKm2,
  areaLoKm2, flowShareManual }] }`; no actor, written by the migration),
  `settings.flow_method_reset` (286, issue #658: a project moved from
  Fragmentation to Per unit, `{ unitRain, fitted }`, the stored setting as
  it was and whether it had a fit, its own or a calibration zone's; no actor,
  written by the migration),
  `model.ewr_rules_reset` (220, issue #523 B4: the stored rules that kept
  water for the EWR were switched off, `{ rules: [...] }`, each
  `{ kind: 'damPassInflow' | 'unitHandsOff', id, name }`,
  `{ kind: 'offtakeHandsOff', id, from, to }` or
  `{ kind: 'restrictionEwrTrigger', siteNodeId, level }`; no actor, written
  by the migration),
  `allocation.created/changed/deleted/imported/import_deleted` (038:
  registration numbers, file name and hash, counts; never a holder's name;
  `allocation.demo_loaded/demo_removed`, 315, counts only;
  a viewer reads `allocation.created/changed/deleted` without the
  registration number and volume until an owner lets viewers read each
  volume: the History reads every subject through `app_audit_subject`, 190;
  of a `publication.published` event of a cap or full-allocation run, that
  reader gets no `perFarm`, 365),
  `api_key.created/revoked` (039: key id, name, prefix, scopes, allowed
  series, lifetime; never the key or its hash), `alert_rules.changed` (051:
  an editor switched alert kinds on or off or changed a threshold),
  `team_thresholds.changed` (055: a team admin changed the portfolio's
  traffic-light thresholds, `{ teamId, team, from, to }`, each side
  `{ green, amber, source }`; written on every project of the team, see
  [§ Teams](#teams-002_teamssql-008_team_viewersql-055_team_settingssql)),
  `team_member.added/role/removed` and `team.deleted` (072: who reaches the
  project through its team; `{ teamId, team, userId, displayName, teamRole,
  role }` with `role` the project role the team role gives, `from`/`to`
  for a role change, `self` for a leaver, `via: 'invite'` for an accepted
  invite, which app_accept_invites records; `team.deleted` has `members`;
  each written on every project of the team),
  `project.mfa_requirement` (`{ on }`: an owner turned the project's
  two-step sign-in requirement on or off) and `team.mfa_requirement`
  (`{ teamId, team, on }`, a team admin the team's, on every project of the
  team; 204, [§ Requiring two-step
  sign-in](#requiring-two-step-sign-in-204_mfa_opt_insql)),
  `team_member.mfa_reset` (205: a team admin removed a member's lost
  second factor; the same subject as `team_member.removed`, on every
  project of the team; the member's access is unchanged),
  and restores. A key's ingest
  records `series.created/merged` as the key, with its optional `source`
  label in the subject, and no series revision (like a data feed).
- **Account deletion (048, decision D12).** Deleting an `app_user` row (an
  operator act on a POPIA request; there is no self-service path yet)
  pseudonymises instead of deleting: the `app_user_pseudonymise` trigger
  (`SECURITY DEFINER`, before the row goes) sets `actor_label` to
  `Deleted user` on every event they acted in, `displayName` to
  `Deleted user` in every event whose subject's `userId` is theirs, and
  `author` in every `note.deleted` about their note, and (383)
  `handedFrom` in a team project's hand-over event (`handedFromId`, or for
  older events the `member.removed` event of the same transaction), and
  deletes every invite addressed to them, live or expired; then the
  foreign key clears `actor_user_id`. The events, kinds and times stay (the project's
  audit trail). What every other foreign key to `app_user` does is
  classified in `catalogue.db.test.ts` (`APP_USER_ON_DELETE`: cascade or
  set null; none restricts since 138);
  `auth/account-deletion.db.test.ts` checks the outcome.
- **Evidence that names its maker (138, issue #112).** `project.created_by`,
  `team.created_by`, `model_run.created_by`, `run_uncertainty.created_by`,
  `run_nomination.nominated_by`, `project_import.imported_by` and
  `scenario.owner_user_id` were `RESTRICT`, so an account that had made any of
  them couldn't be deleted. They are `ON DELETE SET NULL` and nullable now:
  the evidence stays, the name goes ("keep the evidence, remove the name";
  never reassigned, which would make the record false). The maker is still
  required where it was: `app_maker_kept` (BEFORE INSERT OR UPDATE OF
  `created_by` on `project`, `team` and `model_run`) refuses an insert
  without one (`not_null_violation`) and any change but clearing it once its
  account is gone (`check_violation`); the other four are stamped from the
  session by their insert triggers. `run_uncertainty_complete` and
  `scenario_guard` let the key's SET NULL through (an update whose only
  change is that column going to NULL, for an account that no longer
  exists), as 052 and 066 did for their keys. Before the row goes,
  `app_user_pseudonymise` also deletes the person's still-`started`
  ensembles and their **draft applications** (`origin = 'applicant'`,
  `status = 'draft'`) with those drafts' runs; a draft the project keeps
  (public comments, an evidence pack, or a pinned, nominated or cited run)
  stays, its applicant cleared. Deletion is still refused, at commit, for
  the only owner of a project or the only admin of a team
  (`project_member_keep_owner`, `team_member_keep_admin`). The readers that
  joined `app_user` on these columns left-join it, and the API answers
  `null` for the maker's name.
- **Deleting your own account (143, issue #112).** `app_delete_my_account()`
  (`SECURITY DEFINER`, `search_path` pinned, `EXECUTE` for `water_app`
  only, no arguments) deletes the `app_user` row of `app_current_user_id()`
  and nobody else's, and refuses a transaction with no user (`42501`).
  `DELETE /auth/me` calls it under `withUser`, after recording the audit
  events, so everything above (the keys, `app_user_pseudonymise`, the
  owner and admin checks) runs exactly as for the operator's deletion.
  water_app still has no `DELETE` on `app_user` (068).
- **Data-subject export (052).** `app_subject_export()` (`SECURITY
  DEFINER`, `search_path` pinned, `EXECUTE` for `water_app` only, no
  arguments) returns, as one jsonb document, the rows keyed to
  `app_current_user_id()` that RLS hides from their subject: the audit
  events they made or that name them (`actor_user_id`, `subject.userId`,
  `note.deleted`'s `subject.authorId`, the keys 048 pseudonymises), invites
  to their verified address, the notes they wrote, their sign-offs, and their
  alert and report-schedule choices. `GET /auth/me/export` reads the rest
  under RLS. Every foreign key to `app_user` is listed as exported or left
  out (with why) in `auth/export.ts` `USER_FK_COVERAGE`, and every
  `app_user` column in `APP_USER_EXPORTED` / `APP_USER_EXCLUDED`;
  `auth/export.db.test.ts` fails when a new one isn't.
- **Change sets.** `withUser` sets `app.change_set_id` to a fresh UUID per
  request (transaction-local), read by `app_change_set_id()`, so a save and
  the farmer unlinks it caused show as one entry.
- **`project.history_since`**: when recording started for the project (its
  creation, or the migration's time for an older project). The History tab's
  empty state says "History starts from {date}".
- **Access.** Viewers and above read all three tables; farmers see nothing
  (D4), and strangers nothing. `water_app` has `SELECT` and `INSERT` only,
  and there is no `UPDATE` or `DELETE` policy for anyone (append-only; the
  catalogue test lists them in `APPEND_ONLY`). Only the retention trigger
  deletes, and only old `series_revision` rows of the series being written.
- **Restore** always writes a *new* revision pointing at what it restored
  (history is never rewritten). It answers `409` when the inputs already
  match, and when the old model fails today's validation. A restored farm
  node comes back with its old id but **without its farmer links** (they were
  cascaded away); the response and the UI list whom to re-link, from the
  `farmer.unlinked` events. Series values aren't part of a model version:
  they come back only through `series_revision`, within its retention. A
  scenario run's inputs can't be restored into the project (`409`): they are
  the scenario applied to its base run (WP-3.2).
- **Relation to run snapshots.** A run's `inputs` is an occasional full
  checkpoint; `model_revision` is the continuous record between checkpoints,
  in the same shape. "Why did the result change between run A and run B?" is
  the revisions between their dates; "restore the inputs this run used"
  writes `A.inputs.{settings, model}` as a new revision.
- **The guard.** `backend/src/history/write-routes.db.test.ts` is a table of
  every non-GET route under `/projects/:id`: each either `records` (with a
  `call` that proves the revision or event is written) or is `exempt` with a
  reason. A new write route fails the inventory until it's listed. Exempt
  today, with reasons in the table: project delete, feed
  run-now, evidence nomination (its own append-only history), uncertainty
  ensembles, `POST /reports`, the allocation import preview (writes
  nothing), notes (each is its own record), queuing or cancelling a
  yield job (the `yield_result` row keeps who asked), starting a sweep
  (the `scenario_sweep` row keeps who asked, its base run and its members'
  ops), and starting an outlook (the `seasonal_outlook` row keeps who
  asked, its base run, season, levels and share).

### Stored run inputs (021_series_blob.sql)

Roadmap WP-3.1: a run can be recomputed exactly years later, whatever
happens to the live project. `storeRun` writes each input series' values
to a content-addressed store and `loadRunInput(db, runId)`
(`backend/src/runs/execute.ts`) rebuilds the run's exact `ModelInput`: the
snapshot's settings and model plus the stored series. The DB test
`runs/reproducible.db.test.ts` re-runs `runModelChecked(loadRunInput(run))`
on all three example catchments and finds the stored summary and every
daily output byte-identical (compared as RFC 8785 canonical JSON, engine
`canonicalJson`).

- **`series_blob`** `(project_id, sha256)` PK, `"values" float8[]`,
  `created_at`. `sha256` is the snapshot's `valuesSha256` for those values
  (hex, `CHECK`ed). The start date is not part of the content; it is on the
  reference. Deduplicated **within a project**: a series that didn't change
  between runs is stored once however many runs use it. Not across projects,
  on purpose ([security.md](./security.md#authorization-per-project-roles-enforced-by-postgres-rls)).
- **`run_input_series`** `(run_id, kind)` PK, `project_id`, `start_date`,
  `sha256`: which blob each kind of the run used. `run_id` → `model_run`
  cascade; `(project_id, sha256)` → `series_blob`, `NO ACTION` (checked at
  the end of the statement, so deleting a whole project still cascades, but
  no statement can leave a run pointing at a missing blob). Index
  `(project_id, sha256)` covers both foreign keys and the lookups below.
  `series_id` (056_accepted_series): the series the kind was read from (the
  first of the kind by name, `loadModelInput`), set by `storeRun` for a run
  of the live model (`RunPlan.seriesIds`); NULL for a scenario run, a run
  before 056 (no backfill: which series it read can't be known for
  certain), or once the series is deleted (`(project_id, series_id)` →
  `time_series (project_id, id)` `ON DELETE SET NULL (series_id)`, covered by
  `(project_id, series_id)`). The `run_input_series_series_kind` trigger
  refuses a series of another kind. The ingest hold reads the latest manual
  run's input of a series as a person's accepted values, through
  `app_api_key_accepted_series(p_series)` (`SECURITY DEFINER`: a key reads no
  run; only for a series of the key's project it may write; the latest
  `trigger = 'manual'`, non-scenario run whose input names the series).
- **Writes.** `storeRun` stores the inputs last, after the outputs, under
  the project's run lock (`lockProjectRuns`, the advisory lock `trimRuns`
  already took): it asks which of the run's hashes the project already holds,
  inserts only the new values (`ON CONFLICT DO NOTHING`), then the run's
  references. A reference may only be inserted by an editor, for a run of the
  same project saved in the same transaction (`model_run.created_at =
  now()`). Nothing updates either table.
- **Writes.** A blob is stored only through `app_store_series_blob(project,
  valuesJson)` (074_series_blob_digest; `SECURITY DEFINER`, an editor or a
  contributor): it keys the blob by the SHA-256 of the JSON text it is given
  (`seriesDigest`, so the key is `seriesHash`) and stores the values parsed
  from that same text, `ON CONFLICT DO NOTHING`. `water_app` has no
  `INSERT` on `series_blob`, so a caller never chooses the key.
- **Reads.** `series_blob` is visible through a `run_input_series` row the
  user can see, which is visible through a `model_run` the user can see
  (viewer). `loadRunInput` re-hashes each blob and checks it against the
  snapshot's hash, start date and length.
- **`loadRunInput` errors** (`RunInputError.problem`): `not_found` (no such
  run visible to the user); `not_reproducible` (saved before 021, so it has
  snapshot hashes but no stored series: "this run is not reproducible from
  stored inputs: it was made on YYYY-MM-DD, before runs stored their input
  series"); `inconsistent` (a stored series is missing, or disagrees with the
  snapshot's start, length or SHA-256; never expected, and the run is then
  not presented as reproduced). No backfill: older runs keep hash-only
  snapshots.
- **Checking a reproduction** (`GET …/runs/:runId/reproduce`,
  `backend/src/runs/reproduce.ts`, [api.md](./api.md#runs)): the server
  re-runs `runModelChecked(loadRunInput(run))` with its current engine and
  compares the summary (path by path, as RFC 8785 canonical JSON after the
  same JSON normalisation storage applies) and every `run_series` array
  (value for value, non-finite as `null`), answering `identical`, `differs`
  (with the list: summary paths, series with their differing days, first
  date and largest difference), `not_reproducible`, `inconsistent` or
  `failed`. On a Node below the floor (issue #973) it re-runs nothing and
  gives no verdict (`503 reproduce_node_below_floor`). Read-only; nothing is stored. `RunMeta.reproducible` is the same
  test `loadRunInput` makes (the run has stored references, or no input
  series at all), so the Runs tab can tag a run from before 021 without a
  request.
- **Garbage collection and retention.** A reference goes with its run
  (cascade: trimmed by the cap, deleted by an editor, or the whole project).
  The statement-level `run_input_series_gc` trigger (`series_blob_gc`,
  `SECURITY DEFINER`, `search_path` pinned) then deletes every blob of the
  affected projects that no remaining run references. So a blob lives exactly
  as long as some run uses it: blobs of kept runs (pinned, nominated, cited)
  are never collected, a trimmed run's are, unless a newer or kept run shares
  them. The run lock serialises this against a new run reusing the same blob
  (the trim and the `DELETE …/runs/:runId` route take it too).
- **Storage.** Measured on the largest example (Sandspruit: 4 input series,
  16 447 days each, about 525 KB raw): its blobs take **52 KB** on disk after
  TOAST compression (13 KB a series), stored once. Each further run that
  reuses them adds only its references, **~0.6 KB** (4 rows), against
  **~5.1 MB** of `run_series` outputs for the same run; a re-uploaded series
  adds one compressed array (~13 KB here) the first time a run uses it. So the
  input store is about 1 % of the first run and noise after that; the
  outputs cap (`RUNS_KEPT_PER_PROJECT`) remains what bounds a project's size.
  A project's input store is bounded by the distinct series versions its
  kept and newest runs used.
- **Cost.** `executeRun` on the examples, median of 9 (runs reusing their
  inputs): Kleinberg 823 → 837 ms, Droëvlei 617 → 644 ms, Sandspruit
  1440 → 1469 ms (+2–4 %, one extra lookup and the reference insert; the run
  lock is held from the input writes to commit, where the trim already held
  it).

**Cited runs (021_series_blob.sql, 022_publication.sql, 024_scenarios.sql).**
A run a publication holds (WP-2.3), a scenario is based on (WP-3.2), or that
an evidence pack or assessment cites (WP-3.13, WP-3.14) must never be trimmed
or deleted, and no editor action may lift that (unlike a pin). "Cited" is
derived, not stored: `model_run_cited(p_run uuid)` (SQL, `STABLE SECURITY
DEFINER`, `search_path` pinned) is part of `RUN_KEPT_SQL`, so `trimRuns`
spares a cited run, it doesn't count against the cap, and the `DELETE` route
answers `409` (`run is published: …` for a publication, `this run is cited by
scenario "…", so it is kept` for a scenario). Its body since 024 is
`EXISTS (… run_publication p WHERE p.run_id = p_run) OR EXISTS (… scenario s
WHERE s.base_run_id = p_run)`. **Each later citing table's migration adds one
clause**: `CREATE OR REPLACE FUNCTION model_run_cited` with the latest body
(024's) plus `OR EXISTS (SELECT 1 FROM <table> WHERE <run column> = p_run)`,
same signature, `SECURITY DEFINER` and `search_path`, alongside a `NO ACTION`
foreign key to `model_run`, and adds its kind to `CITED_BY_SQL`
(`backend/src/runs/execute.ts`, `RunMeta.citedBy`: `publication`,
`scenario`, `signoff` (036) and `pack` (112) today). The latest body is 112_evidence_pack's. `RUN_KEPT_SQL`, `trimRuns` and the routes need no change.
`SECURITY DEFINER` so a citation the caller can't see still keeps the run. A
cited run's pin doesn't count against the 10-pin ceiling, and unpinning one
is `409`. **The publication-history cap (keep the newest 12) skips a
publication whose run a scenario is based on** (024 re-creates
`run_publication_cap` from 022's body): the scenario still keeps the run
either way, but its "published" provenance, what a scenario base's banner and
WP-3.3's "the base must be published" rest on, would otherwise vanish. So a
project holds at most 12 publications plus one per scenario base.

### Scenarios (024_scenarios.sql)

Roadmap WP-3.2, [scenarios.md](./scenarios.md). A scenario is a named, ordered
list of overrides (engine `ScenarioOp`) on a **base run**, applied to that
run's stored input (above), never the live model.

- **`scenario`**: `id`, `project_id` (→ `project`, cascade), `name` (1–200
  characters, unique ignoring case and surrounding spaces: a team scenario's
  among the project's team scenarios (`scenario_team_name_idx`), an
  application's among its owner's applications
  (`scenario_application_name_idx`), since 049, so that naming a draft never
  says a hidden one exists; `scenario_project_idx` covers the project foreign
  key),
  `description` (≤ 4 000), `base_run_id` (→ `model_run`, `NO ACTION`), `ops
  jsonb` (an array of at most 500 ops and 1 MiB of JSON text, `CHECK`),
  `ops_sha256` (hex, the SHA-256 of the ops as RFC 8785 canonical JSON,
  written by the API), `owned_node_ids uuid[]` (≤ 500: the proposer's own
  nodes; ops on them are proposals, the rest baseline assumptions),
  `owner_user_id` (→ `app_user`), `status` (`draft` | `submitted` |
  `withdrawn` | `decided`), `created_at`, `updated_at`, and since
  `047_scenario_op_names` `op_names jsonb` (an array of `{ id, name }`,
  sorted by id, ≤ 2 000 entries: the display names of the nodes and crops
  the ops name, taken by the API from the base run's snapshot whenever the
  ops or the base are written, so an op on a node a rebase dropped still
  reads by name; display only, not in `ops_sha256`; 047 backfilled it from
  each scenario's base). An application (`origin = 'applicant'`) keeps only
  its own nodes' names, since its applicant sees every other node
  anonymised. Indexes cover `base_run_id` and `owner_user_id`. Since
  `129_scenario_statement`, `purpose_need`, `mitigation` and `monitoring`
  (text, `''` until answered, ≤ 4 000 each, `CHECK`): the answers to the
  evidence report's fixed Appendix C prompts (engine `APPLICANT_PROMPTS`,
  [design/evidence-report.md § 4.3](./design/evidence-report.md)). Three
  columns rather than a jsonb (no existing column fits: `ops` is hashed and
  snapshotted, `op_names` is display names), each with its own limit. No
  new policy or grant: 045's scenario policies and 024's table-level grant
  cover them, so who reads and writes them is who reads and writes the
  scenario. Like `description`, a submission doesn't freeze them; a
  decision can't change them (`scenario_guard`, below). Since
  `166_public_participation`, `objection_address` (≤ 500, trimmed) and
  `objection_closing_date`: where and by when written objections go, as the
  application's notice gives them (GN R267 reg 17(4)(b)(vi)–(vii)); an
  application's only (`scenario_objection_application`), and frozen once it
  is submitted (`scenario_objection_frozen`, its own trigger). Since
  `294_wula_reference`, `wula_number` (NULL until given; trimmed, 1–100) and
  `wula_works jsonb` (`[]` until given; `[{ ref, text }]`, at most 50, `ref`
  trimmed 1–20 and unique, `text` trimmed 1–1 000, nothing else: `CHECK
  (app_wula_works_ok(wula_works))`, an `IMMUTABLE` function with a pinned
  `search_path`): the water-use licence application the scenario models, on
  any scenario. Each op names the works it models by its `ref` (the op's
  `works` key, inside `ops`, so hashed into `ops_sha256`). No new policy or
  grant (045's scenario policies and 024's table-level grant cover them), no
  foreign key; frozen once the scenario isn't a draft
  (`scenario_wula_frozen`, its own trigger, as 166's).
- **`scenario_alternative`** (298_scenario_alternatives, [scenarios.md
  § Mitigation alternatives](./scenarios.md#mitigation-alternatives)): the
  mitigation alternatives a scenario cites, one row each: `scenario_id` (the
  citing one), `run_id` (the cited run, `→ model_run ON DELETE CASCADE`),
  `alternative_scenario_id` (that run's scenario, `ON DELETE CASCADE`),
  `position` 0–2 (`UNIQUE (scenario_id, position)`: at most three), `label`
  (trimmed, 1–80), `UNIQUE (scenario_id, run_id)`; `assert_same_project` on
  all three references and a covering index on each foreign key. Never
  updated: replaced (delete, insert), and only while the citing scenario is
  a draft. `scenario_alternative_guard` (`SECURITY DEFINER`, since an
  applicant reads no run row) refuses an `UPDATE`, a change once the citing
  scenario isn't a draft (`check_violation`, or `restrict_violation` on a
  delete, which fails the cited scenario's own deletion too), and a run that
  isn't one of `alternative_scenario_id`'s, of the same origin and (an
  application's) owner, on the citing scenario's base run.
  `scenario_alternative_rebase` drops those on another base when a draft is
  rebased. RLS: read with the citing scenario (`app_scenario_readable`),
  inserted and deleted by whoever may change it (scenario_update's rule); no
  `UPDATE` grant. `app_scenario_alternatives` and
  `app_scenario_alternative_candidates` (`SECURITY DEFINER`, each checking
  the caller first) list them, and the runs the caller may cite. A run a
  scenario past draft cites is readable with that scenario
  (`app_alternative_run_readable`, a branch of `model_run_select`,
  `app_hidden_scenario_runs`, `app_run_digest`, `app_run_allocation_holders`
  and `_kinds`), and kept (`model_run_cited`; also while the citing scenario
  has an evidence pack); a draft's citation keeps nothing.
- **`NO ACTION`, not the plan's `RESTRICT`**, on `base_run_id`: checked at the
  end of the statement, so deleting a whole project (which cascades to both
  `model_run` and `scenario`) still works, as for `run_nomination`. Any other
  delete of a base run fails, and `model_run_cited` keeps it from being tried.
- **`model_run.scenario_id`** (→ `scenario`, `ON DELETE SET NULL`, partial
  index `WHERE scenario_id IS NOT NULL`): which scenario made the run. Set on
  insert only (the app has no `UPDATE` on it). The run's own snapshot keeps
  what the scenario was when it ran, in `inputs.scenario`: `{ id, name,
  baseRunId, ops, opsSha256, ownedNodeIds, classified }`, so deleting,
  editing or rebasing the scenario never changes what its runs say.
- **`model_run.from_scenario`** (188_scenario_run_flag, issues #380, #381): a
  stored generated column, `scenario_id IS NOT NULL OR inputs ? 'scenario'`.
  Deleting a scenario clears its runs' `scenario_id` but not their
  `inputs.scenario`, so a run of a deleted scenario stays a scenario run.
  **Tell a run of the model from a scenario run by `from_scenario`, never by
  `scenario_id IS NULL`** (the API's `fromScenario`, the frontend's
  `isScenarioRun`): the nomination stamp, `scenario_guard`, the sweep,
  outlook, assessment and evidence-pack guards, `run_publication_model_run`,
  the published-run readers for contributors, the API-key accepted series,
  the hold on automatic runs, the portfolio's newest run and the sign-off
  statement all do. `scenario_id` stays the live link: joins, and who may
  read a run (a run with no scenario left to gate on is its project's
  viewers', 045). Guards: `catalogue.db.test.ts` lists every remaining
  `scenario_id IS [NOT] NULL` in the catalogue with why (another table, the
  link, or access), `backend/src/runs/scenarioRun.test.ts` the same for the
  backend's queries, `frontend/src/lib/components/runs/scenarioRun.test.ts`
  for a run's `scenarioId` in the frontend. A tombstone (keeping the deleted
  scenario row) was rejected: it would need a soft delete through every path
  that deletes a scenario, and keep a deleted application's name and ops.
- **Triggers.** `scenario_guard` (BEFORE INSERT, UPDATE, DELETE; `SECURITY
  DEFINER`, `search_path` pinned): stamps `owner_user_id` from the session and
  the times; the base must be a run of the **same project** and not itself a
  scenario run (`foreign_key_violation` / `check_violation`); `project_id`,
  owner and creation time never change; a scenario that isn't a `draft` is
  **frozen** (its `ops`, `ops_sha256`, `base_run_id` and `owned_node_ids`
  can't change) and a `submitted` or `decided` one can't be deleted; status
  moves only `draft → submitted → withdrawn | decided`, `withdrawn → draft`;
  an assessor's decision changes nothing else in an application (its name,
  description and, since 129, its three prompt answers). Latest body:
  `188_scenario_run_flag` (the base's scenario run test reads
  `from_scenario`, so a run of a deleted scenario is refused as a base too).
  `model_run_scenario_same_project` (BEFORE INSERT): a run's scenario is one
  of its own project's. The API answers each of these with a `409` first.
- **RLS**: `SELECT` viewer, `INSERT` / `UPDATE` / `DELETE` editor. **Farmers
  read nothing** (no policy names them, so the viewer floor refuses them), as
  for `model_run`: a scenario's ops and base name every farm. 045 replaced
  these four with origin-aware ones (§ Applicants); a team scenario keeps
  exactly this rule. `water_app` has `SELECT, INSERT, UPDATE, DELETE`.
- **`run_series.node_id` since 024.** 001 made it a foreign key to `node`
  (`ON DELETE CASCADE`) with a same-project trigger. A scenario run stores
  series for nodes the live model never had (`node.add`), and the cascade
  deleted a node's series from every earlier run when the node was deleted
  from the model, so a kept or cited run silently lost part of its results.
  The key, its trigger and its index are gone; the statement-level
  `run_series_nodes_in_run` triggers (AFTER INSERT and AFTER UPDATE, one
  read of each run's snapshot per statement) check that every row's run is
  in the same project and its `node_id` is a node of that run's
  `inputs.model.nodes`. A run's series now go only with the run.
- **Concurrency.** Creating, rebasing and deleting a scenario take the
  project's run lock (`lockProjectRuns`) first, as `trimRuns` does, so a trim
  never misses a citation being added in the same moment. A scenario run
  takes the same lock before it reads its scenario, and the delete and
  rebase routes take it before they touch the row, so a run racing either
  waits for it. (Until 045 the run also held the row `FOR KEY SHARE`; that
  lock needs the `UPDATE` policy, which a shared member or an assessor
  running an application doesn't pass.) A submit holds the row `FOR UPDATE`
  from its check to its commit, so the ops it checked are the ones frozen.
- Guards: `backend/src/scenarios/scenarios.db.test.ts` (with positive
  controls), the catalogue tests (RLS, grants, covering indexes,
  `search_path`) and the route inventories (auth and farmer `403`).

### Sign-offs (036_signoff.sql)

Roadmap WP-3.13. A registered professional's signature on one run: who they
are and that the work is within their competence, free of an undisclosed
conflict; that its input data, calibration, EWR tables, network (or
scenario) and assurance levels are appropriate; that they reviewed the
results for plausibility; and that they read its known limitations
([model.md §2.10f](./model.md#210f-validation-statement-and-known-limitations-engine--0312-roadmap-wp-313)).

- **`signoff`**: `id`, `project_id` (→ `project`, cascade), `run_id` (→
  `model_run`, `NO ACTION`: a project delete still cascades, any other delete
  of a signed run fails), `user_id` (→ `app_user`, `SET NULL` so an account
  deletion keeps the professional record), `full_name` (1–200),
  `registration_body` (1–100: `sacnasp` or `ecsa` from `signoff-3`, the
  signer's free text on earlier rows), `registration_category` and
  `registration_field` (092_signoff_registration: codes of the engine's
  `liability/registration.ts` lists, shape `^[a-z_]{1,40}$`; NULL on
  `signoff-1` and `-2` rows), `registration_no` (1–50,
  self-declared, never checked against the register), `scope` (1–1 000: what
  the signature covers, in the signer's words), `statement_version`
  (`signoff-4` today; rows made earlier keep `signoff-1` to `signoff-3`, and
  every row keeps the version and hash it was signed under), `statement_sha256` (hex: the SHA-256 of the engine
  statement's RFC 8785 text, `signoffStatementText`), `disclaimer_version`,
  `signed_at`. Indexes cover the project, the run and the user.
  `signoff_same_project` (`assert_same_project('run_id')`): the run is one of
  the project's.
- **Registration recorded (092).** `signoff_registration_recorded`: a row of
  any statement version but `signoff-1` and `signoff-2` has a `sacnasp` or
  `ecsa` body and a category and field. The allowed codes, and which
  categories may sign, live in the engine, not the database, so a
  re-prescribed category list (the draft Natural Scientific Professions
  Bill) is a code change; the route refuses a candidate, certificated or
  specified category. The table is insert-only, so the conditional check
  binds every new row and leaves older ones as recorded.
  `app_subject_export` carries both columns.
- **Immutable.** `water_app` has `SELECT, INSERT` only and no policy allows
  `UPDATE` or `DELETE` (catalogue `APPEND_ONLY`). A correction is a second
  sign-off.
- **Bound to the words shown.** The route rebuilds the statement for the run
  (engine version, scenario or not, the generated limitations, the
  disclaimer version) and refuses a hash that isn't that statement's, so a
  signature can't be carried over to wording the signer never saw.
- **Cites its run**: `model_run_cited` (036; latest body now 112) is true for a
  signed run, so `trimRuns` and the run `DELETE` route keep it, and
  `citedBy` lists `{ kind: 'signoff', name: <signer> }`.
- **RLS**: `SELECT` viewer; `INSERT` editor, with `user_id =
  app_current_user_id()` (no one signs as someone else). Farmers read
  nothing. Each sign-off writes `audit_event` `signoff.created` in the same
  transaction.
- **A pack target (112).** `pack_id` (→ `evidence_pack`, `NO ACTION`,
  indexed) signs an evidence pack; `run_id` is nullable since, and
  `signoff_one_target` holds exactly one of them set.
  `signoff_statement_target`: a `pack-` statement version (`pack-signoff-1`)
  goes with a pack and any other with a run. `signoff_pack_draft` refuses a
  sign-off of a pack that isn't a draft, reading the pack row `FOR SHARE`
  (288), so a sign-off sent while the pack is being issued waits for the
  issue and is then refused. `signoff_same_project` checks both
  targets. `signoff_select` (from 045) shows a pack's sign-off to whoever
  reads the pack. [§ Evidence packs](#evidence-packs-112_evidence_packsql).
- Two-step sign-in on signing: a pack's sign-off always needs it with a
  code from the last 10 minutes, a run's where the project requires it
  (204; [security.md § Two-step sign-in](./security.md#two-step-sign-in)).
  A signer's sign-offs are in their
  data export (`app_subject_export`, 054; the registration columns since
  092; `packId` since 112). Guards: `backend/src/signoffs/signoffs.db.test.ts` (positive
  controls), the catalogue tests and the route inventory.

- **Who signed as what (167_signers).** `signoff.kind`: `specialist` (the
  professional statement issue needs) or `review` (an authority-side
  reviewer's second sign-off of a pack, by an editor; `signoff_review_pack`:
  never a run's).
- **The registration check (167).** `registration_check`: `project_id` (→
  `project`, cascade), `user_id` (→ `app_user`, `SET NULL`), body, category,
  number, `register_name`, `outcome` (`registered` | `not_registered`),
  `checked_by_org`, `checked_at`, `note`, `recorded_by` (→ `app_user`,
  `SET NULL`), `recorded_at`; insert-only (`registration_check_insert_only`)
  and written only by `app_record_registration_check` (an owner, or a member
  acting for the authority). `signoff_registration_check (signoff_id,
  check_id)` binds a sign-off to the check that stood at issue
  (`app_pack_bind_registration_checks`). `registration_check_forget` deletes
  an unbound check whose account is gone. `project.require_registration_check`
  (boolean, default true; only an owner changes it,
  `project_registration_check_owner`): issue waits for the checks.

### Evidence packs (112_evidence_pack.sql)

Roadmap WP-3.14, [evidence-pack.md](./evidence-pack.md). One version of a
licensing evidence pack: its frozen manifest and hash, and its lifecycle.

- **`evidence_pack`**: `id` (set by the server: it is in the manifest),
  `project_id` (→ `project`, cascade), `scenario_id` (→ `scenario`, `NO
  ACTION`; NULL for baseline evidence), `baseline_run_id` (→ `model_run`,
  `NO ACTION`, not a scenario run), `scenario_run_id` (→ `model_run`, `NO
  ACTION`, a run of `scenario_id`; set exactly when `scenario_id` is),
  `version` (≥ 1; 1 exactly when `supersedes_pack_id` is NULL),
  `supersedes_pack_id` (→ `evidence_pack`: the issued pack it replaces, as
  its version + 1), `status` (`draft`, `issued`, `superseded`, `withdrawn`),
  `manifest` (`jsonb` object: engine `buildPackManifest`, `pack-1`),
  `manifest_sha256` (unique hex; its first 12 digits, the short code, are
  unique too: `evidence_pack_short_code_idx`), `report_version`,
  `engine_version`, `pdf_key`/`pdf_sha256`/`pdf_pages` (NULL until the
  PDF is recorded, 119 below) and
  `bundle_key`/`bundle_sha256` (NULL until built, each set as a set; the
  bundle is built when the pack is issued, 122),
  `created_by` and `issued_by` (→ `app_user`, `SET NULL`), `created_at`,
  `issued_at`, `superseded_by_pack_id` (→ `evidence_pack`),
  `status_reason` (1–1 000, the withdrawal's). A check ties each status to
  its columns (a draft has no issue date, successor or reason; issued and
  superseded have an issue date; superseded names its successor; withdrawn
  has a reason). Every foreign key has a covering index.
  `evidence_pack_one_issued` (an exclusion constraint on the project and
  `coalesce(scenario_id, project_id)` where `status = 'issued'`, deferred to
  commit): one issued pack per application, and one for baseline evidence.
- **Same project**: `evidence_pack_same_project`
  (`assert_same_project`, extended from 022 with `%pack_id` → `evidence_pack`
  and `%scenario_id` → `scenario`) on the scenario, both runs, the
  predecessor and the successor.
- **Immutable** (`evidence_pack_guard`, BEFORE INSERT OR UPDATE): inserted
  as a draft only, its manifest naming the row's own id, version, project,
  engine and report versions (the hash is the backend's to check), and a new
  version of the same application (or baseline evidence) as its
  predecessor; every column but the lifecycle frozen from then on; the
  status moves draft → issued | withdrawn, issued → superseded | withdrawn,
  superseded → withdrawn; issuing needs a sign-off of the pack and stamps
  `issued_at` and `issued_by` from the session; `status_reason` is set once
  with the move to withdrawn, `superseded_by_pack_id` once with the move to
  superseded (naming an issued pack that supersedes this one), the PDF and
  the bundle once; `created_by` and `issued_by` go to NULL only when their
  account is gone (the foreign key's SET NULL).
- **Grants and RLS**: `water_app` has `SELECT, INSERT, DELETE` and
  `UPDATE` on the lifecycle columns only (`status`, `status_reason`,
  `superseded_by_pack_id`; catalogue `COLUMN_ONLY_UPDATE`). The PDF and
  bundle columns aren't granted: their hashes are verified publicly, so only
  `SECURITY DEFINER` setters write them (the PDF's:
  `app_record_pack_pdf`, 119 below; the bundle's, 122 below). `SELECT`: editors, and viewers for a baseline pack
  or when `app_scenario_readable(scenario_id)` (045); `INSERT` editor as
  themselves (`created_by = app_current_user_id()`); `UPDATE` editor;
  `DELETE` editor, drafts only. No policy for contributors, on purpose: the
  manifest names every unit, and a row policy can't hide a column.
- **An applicant's packs** (131_applicant_packs, `SECURITY DEFINER`,
  `STABLE`, search path pinned, `EXECUTE` for `water_app`):
  `app_applicant_pack_meta(project, pack)` is a pack's lifecycle fields
  (`id, scenarioId, title, mode, version, status, issuedAt,
  manifestSha256, supersedesId, supersededById, withdrawnReason, isOwner,
  canShare`) for its application's parties (`app_scenario_party`), when it
  is of an application (`origin = 'applicant'`) and was issued; else NULL.
  `app_applicant_packs(project, scenario)` lists them, newest version
  first. `app_applicant_pack(project, pack)` is one row of `pack, verify`
  (`app_verify_pack`), `figures` (`app_share_pack_projection`, 128, with the
  `k` rule and no changed baseline assumption for the volumes) and `units`
  (`app_applicant_pack_units(report, own)`, IMMUTABLE, not `water_app`'s:
  the report's users, their own by name, `own` being
  `app_application_own_nodes`, 071, plus the nodes only in the application
  run; every other unit in both runs as `{ nodeId, kind, changePts }`, the
  change rounded to whole points, **for the server only** (135_pack_security;
  `app_applicant_pack` also returns the pack's application run for the
  server only): the route keeps
  those downstream of the application in its run's stored model and names
  them as the results view does, then drops the id; NULL
  when the report changed a baseline assumption). Nothing else of the
  manifest ([evidence-pack.md § Applicants](./evidence-pack.md#applicants)).
- **Cites both runs**: `model_run_cited` (latest body here) has a clause for
  each, so `trimRuns`, the unpin and the run `DELETE` keep them, and
  `citedBy` lists `{ kind: 'pack', name: 'version N' }`.
  `scenario_signed_run_guard` (latest body here) refuses deleting a scenario
  a pack cites.
- **Keeps its project**: `project_pack_guard` (BEFORE DELETE on `project`)
  refuses a project with a pack past draft (`restrict_violation`).
- **`app_verify_pack(code)`** (`SECURITY DEFINER`, `STABLE`; latest body:
  368_verify_alternative_errata, which adds the cited alternatives' runs to
  `runs`; 132_verify_pack_run_engines added `runs`; 122_pack_bundle added
  `bundleSha256`): by short code or full hash,
  the printed fields of a pack that was issued, as `jsonb`, or NULL
  ([evidence-pack.md § Verification](./evidence-pack.md#verification)).
  `runs` (each run's `engine_version` and its fits' engines, baseline first,
  then each mitigation alternative the manifest cites, in its order) is for
  the API's errata found since issue and never returned as is.
- **`app_record_pack_bundle(pack, sha256)`** (122_pack_bundle, `SECURITY
  DEFINER`, `EXECUTE` for `water_app`): records the reproduction bundle's key
  (`packs/<project>/<pack>/<sha256>.zip`, derived here) and SHA-256, for an
  editor of the project, only for a pack the caller issued in the same
  transaction (`issued_at = now()`), and once (NULL when one is recorded
  already); returns the key ([evidence-pack.md § Reproduction](./evidence-pack.md#reproduction)).
- **Audit**: `pack.drafted`, `pack.deleted`, `pack.issued`,
  `pack.superseded`, `pack.withdrawn` (ids, version, short code and hash; a
  withdrawal its reason; an issue the bundle's hash), `pack.sent` (the
  issued pack sent to the members acting for the responsible authority,
  licensing build item 13: the recipients' ids, the authority's name and
  whether a note went, never the note), and `signoff.created`
  with `packId`.
- Guards: `backend/src/evidence/packs.db.test.ts`, the catalogue,
  role-ladder, mass-assignment and cross-project sweeps.

**The PDF (119_pack_render.sql;** [evidence-pack.md § The PDF](./evidence-pack.md#the-pdf)**).**

- `job.kind` accepts `pack_render`: issuing a pack (and an editor's
  `POST …/pdf`) queues one as the editor, deduplicated per pack
  (`pack_render:<pack>`); the production retry is `pack_retry:<pack>:<n>`
  and the renderer's answer `pack_result:<pack>`.
- `render_token.pack_id` (§ Reports below): a pack's render token.
- **`app_record_pack_pdf(pack, sha256, pages)`** (`SECURITY DEFINER`,
  `water_app` only): the one writer of `pdf_key`, `pdf_sha256` and
  `pdf_pages`. It needs a signed-in caller with a *running* `pack_render`
  job of that pack as its acting user (`42501` otherwise: no route's
  transaction has one), a pack that was issued (`issued_at`), a lowercase
  hex SHA-256 and at least one page; it sets the key itself,
  `packs/<project>/<pack>/<sha256>.pdf` (`reports/storage.ts` `packPdfKey`
  derives the same), and only once: with a PDF recorded it returns false
  and changes nothing (`evidence_pack_guard` refuses a second write anyway).
- **`app_pack_render_target(pack)`** (`SECURITY DEFINER`, `STABLE`): for
  the production worker's `render-results` answer, the project and the
  acting user of the pack's latest render request, while the pack was
  issued and has no PDF; nothing otherwise (the answer is dropped).
- Guards: `evidence/packs.db.test.ts` (the render issuing queues, its
  session, the retry, failure and recording, the second recording refused,
  downloads), `jobs/trust.security.db.test.ts` (a `pack_render` job naming
  another project's pack touches nothing of it),
  `db/cross-project-refs.security.db.test.ts` (`render_token.pack_id`).

**The applicant's printable copy (165_applicant_copy.sql;** [evidence-pack.md § Applicants](./evidence-pack.md#applicants)**).**

- `job.kind` accepts `applicant_pack_render`: a party of the application
  queues one as themselves (`POST …/scenarios/:sid/packs/:packId/pdf`),
  deduplicated per pack and party (`applicant_copy:<pack>:<user>`); the
  production retry is `applicant_copy_retry:<pack>:<user>:<n>` and the
  renderer's answer `applicant_copy_result:<pack>:<user>` (per party since
  issue #386: they read only their own jobs, so a key shared with another
  member's pending answer would leave them none to get back).
  `job_insert_applicant_copy`
  lets a party insert one for an issued pack of their application
  (`app_applicant_copy_target`, through `app_applicant_pack_meta`);
  `job_select_applicant_copy` lets a contributor read the ones they
  queued.
- **`evidence_pack_applicant_copy`**: one per pack (`pack_id` primary key →
  `evidence_pack`, cascade; `project_id` → `project`, cascade, indexed;
  `evidence_pack_applicant_copy_same_project`), `pdf_key` (a CHECK holds it
  to `packs/<project>/<pack>/applicant/<sha256>.pdf`), `pdf_sha256`,
  `pdf_pages`, `rendered_at`. RLS: the project's viewers and up and the
  pack's parties read; `water_app` has `SELECT` only (catalogue
  `READ_ONLY`). Not the pack's PDF, and not on verify.
- **`app_record_applicant_pack_pdf(pack, sha256, pages)`** (`SECURITY
  DEFINER`): the one writer, as `app_record_pack_pdf` but for a *running*
  `applicant_pack_render` job of the caller's and a caller who is still a
  party; the first copy stands (false after).
- `render_token.purpose` accepts `applicant_pack` (a `pack_id`, no run),
  issued only to a party (`render_token_issue`, `render_token_insert`);
  `app_consume_render_token` returns the purpose too.
- **`app_applicant_copy_render_target(pack)`**: the production worker's
  lookup for the renderer's answer, as `app_pack_render_target`.
- Guards: `evidence/applicant-copy.db.test.ts`, `jobs/trust.security.db.test.ts`
  (a copy job naming another project's pack touches nothing of it),
  `db/catalogue.db.test.ts`, `db/cross-project-refs.security.db.test.ts`.

**The board against full authorised use (165_applicant_copy.sql § 5;** [evidence-pack.md § Both impact bases](./evidence-pack.md#both-impact-bases)**).**

- **`authorised_impact`**: page 1's board over an application run's
  full-allocation pair (licensing build item 8): `application_run_id` and
  `base_run_id` → `model_run` (cascade; `authorised_impact_same_project`),
  `engine_version`, the outcome settings it was built with
  (`year_class_method`, `reserve_site`, the Reserve site's node id or null
  for the outlet), `result` (the engine's `EvidenceAuthorisedImpact`, status
  `ok`: the board, the authorised volumes' mix, when, which engine) and
  `created_at`. RLS: read by a viewer and up who reads the application run
  (`model_run`'s RLS in the policy's subquery); an editor inserts, and
  deletes the run's older ones (the route keeps one per run); no `UPDATE`
  (catalogue `NO_UPDATE`). The pair's runs aren't stored as runs: since
  `evidence-19` (issue #523 G2) `result.reproduction` records how to
  re-derive them and what they give (both results digests, the outcome
  settings, each registered volume's authorisation as at the baseline run,
  from `run_allocation_holder.authorisation`, 226), which a pack's
  reproduction bundle re-runs ([evidence-pack.md § Both impact bases](./evidence-pack.md#both-impact-bases)).

**The server's re-run (154_pack_reproduce.sql;** [evidence-pack.md § Reproduction](./evidence-pack.md#reproduction)**).**

- `job.kind` accepts `pack_reproduce`: issuing a pack queues one in the
  issue's transaction, as the issuer, deduplicated per pack
  (`pack_reproduce:<pack>`, 3 attempts).
- **`pack_reproduction`**: what the job found, one row per pack and engine
  version (`UNIQUE (pack_id, engine_version)`, which covers `pack_id` →
  `evidence_pack`, cascade; `project_id` → `project`, cascade, indexed;
  `pack_reproduction_same_project`). `outcome` is `reproduced`,
  `not_reproduced`, `other_engine` (only the re-runs differ, and a run was
  made with another engine than the one that re-ran it) or `no_bundle`;
  `engine_version` is the engine that re-ran the runs, `run_engines` theirs,
  `bundle_sha256` the bundle checked (the pack's; NULL only for
  `no_bundle`), `checks` every check as `[{ id, ok, detail }]` (the job's
  `stored`, then the engine's `checkPackBundle`), `checked_at`. RLS: read by
  whoever reads the pack (`evidence_pack_select` through the policy's
  subquery); `water_app` has `SELECT` only (catalogue `READ_ONLY`). Not on
  verify: it is the app's own claim.
- **`app_record_pack_reproduction(pack, outcome, engine, run_engines,
  bundle_sha256, checks)`** (`SECURITY DEFINER`, `water_app` only): the one
  writer. It needs a signed-in caller with a *running* `pack_reproduce` job
  of that pack, in its project, as its acting user (`42501` otherwise), a
  pack that was issued, and the bundle the pack records (`no_bundle` only
  for a pack without one; `23514` otherwise); a second outcome for the same
  engine changes nothing and returns false.
- **In parts (302_pack_reproduce_parts.sql).** `job.kind` accepts
  `pack_reproduce_part` (2 attempts). **`pack_reproduce_gathering`**: one
  re-run in parts (`pack_id` → `evidence_pack`, cascade, indexed with
  `created_at`; `project_id`, `job_id` → its `pack_reproduce` job, SET
  NULL; each indexed; `pack_reproduce_gathering_same_project` on insert):
  `engine_version`, `run_engines`, `bundle_sha256`, `checks` (before any
  re-run), `status` `gathering` / `recorded` / `failed` with `problems`
  (one line per stopped part). **`pack_reproduce_part`**: one part
  (`gathering_id` → it, cascade, unique with `position`; `job_id` → its
  job, SET NULL, unique; `project_id` indexed): `part` (engine
  `BundleRerunPart`), `label`, `status` `pending` / `done`, `result`
  (engine `BundlePartResult`). Both: RLS read by whoever reads the pack,
  `water_app` `SELECT` only (catalogue `READ_ONLY`). Writers, `SECURITY
  DEFINER`, `water_app` only: `app_pack_reproduce_fan_out` (from the
  caller's running `pack_reproduce` job of an issued pack, the bundle it
  records, each part's queued job the caller's, naming that part),
  `app_pack_reproduce_part_done` (once, from the part's own running job),
  `app_finish_pack_reproduce` (from a running part job of the gathering,
  every part done: inserts `pack_reproduction` as above, once per engine),
  `app_fail_pack_reproduce` (an editor: failed on its stopped parts, which
  `pack_reproduce_stopped_parts` lists from the job table) and
  `app_fail_stopped_pack_reproductions` (the tick, the worker only).
- Guards: `evidence/packs.db.test.ts` (queued at issue, recorded as
  reproduced, a stored bundle replaced by other bytes recorded as not
  reproduced, the writer's refusals), `evidence/pack-reproduce-parts.db.test.ts`
  (the parts, a dead part, the 302 writers' refusals), `jobs/handlers/pack-reproduce.test.ts`,
  `jobs/trust.security.db.test.ts` (a `pack_reproduce` job naming another
  project's pack touches nothing of it), the catalogue.

**Notices (133_pack_notices.sql;** [evidence-pack.md § Notices](./evidence-pack.md#notices)**).**

- **`pack_notice`**: one "pack issued" or "pack withdrawn" email per pack,
  person and event, ever: primary key `(pack_id, user_id, event)` (it covers
  `pack_id` → `evidence_pack`, cascade); `user_id` (→ `app_user`, cascade),
  `event` (`issued`, `withdrawn`), `project_id` (→ `project`, cascade;
  copied from the pack by the queue function), `status` (`pending` →
  `sending` → `sent`, `skipped` with a `reason`, or `failed`), `attempts`,
  `created_at`, `claimed_at`, `locked_until`, `sent_at`, `settled_at` (when
  it became sent, skipped or failed), `reason` (≤ 200).
  Indexes on `user_id`, `project_id`, the open rows and `settled_at`.
  Purged **30 days** after it is settled (`app_purge_pack_notices`, from
  the tick).
- RLS: SELECT your own rows (`pack_notice_own`). `water_app` holds
  `SELECT` only (135_pack_security revoked 133's write grants) and there is no write policy: every write goes through the
  `SECURITY DEFINER` functions below (`catalogue.db.test.ts` `READ_ONLY`).
- **`app_pack_notice_queue(pack, event)`**: an editor of the pack's project
  only (`42501`), and only for a pack in that state (`23514`; an unknown
  event `22023`). Inserts a row for each person of
  `pack_notice_audience(project, scenario)` (editors and owners, direct or
  through the team, and the application's scenario owner with a role of
  contributor or above; revoked from `water_app`) but the caller, with a
  confirmed, unsuppressed address; `ON CONFLICT DO NOTHING`. A draft that
  was withdrawn queues none (returns 0). NOTIFYs `job_queued`, so the local
  worker ticks at commit.
- **`app_pack_notice_claim(limit, lease)`**, **`app_pack_notice_finish(pack,
  user, event, status, reason)`**, **`app_purge_pack_notices(age ≥ 30 days)`**:
  the worker's own context only (no user and no API key,
  `alert_worker_context`); the claim returns each notice with the pack's
  public facts (version, manifest hash, the replaced version, the withdrawal
  reason) and fails a notice left `sending` past its lease rather than
  re-sending it.
- Guards: `evidence/notices.db.test.ts`, the catalogue
  (`APP_USER_ON_DELETE`: cascade), `db/cross-project-refs.security.db.test.ts`
  (`pack_notice.pack_id`: not writable), `auth/export.db.test.ts`
  (`USER_FK_COVERAGE`: the `packNotices` section).

### Engine errata notices (153_erratum_notices.sql)

The known-defect procedure's emails ([legal/known-defect-procedure.md](./legal/known-defect-procedure.md),
issue #103). The errata themselves live in code (`ENGINE_ERRATA`, from
[engine-errata.md](./engine-errata.md)); the database records only which
were swept and who was mailed.

- **`erratum_sweep`**: one row per erratum id with the range it was swept
  with (`keyed_on`, `first_affected`, `fixed_in`). Public facts; a signed-in
  person reads it (`erratum_sweep_read`; never an API key, which sees only its
  own series), only `app_erratum_sweep` writes it.
- **`erratum_notice`**: one notice per erratum, project and recipient, ever (411: the notices a sweep claims for one owner and project go out as one email listing every erratum, each keeping its own outcome)
  (the primary key), with `run_count` (the project's runs in range when
  swept; the email no longer prints it: since issue #974 it counts, as the
  recipient at send time, only the things each erratum reaches, from the
  tables below, backend `errata/reach.ts`, and settles a notice whose
  erratum reaches nothing in the project as skipped) and pack_notice's life (pending → sending → sent | skipped |
  failed). Personal: cascades with the account, in the data export
  (`erratumNotices`), purged **30 days** after it is settled. RLS: SELECT
  your own rows (`erratum_notice_own`); `water_app` holds `SELECT` only.
- **`app_erratum_sweep(errata jsonb)`**: the worker's context only. For each
  erratum not yet swept with its range, finds the projects with a run whose
  engine (`model_run.engine_version`, or for a `fit` erratum any of
  `run_fit_engine_versions(inputs, summary)`, every applied calibration
  location's fit's engine, 313 below; from 289 to 313 only the headline
  location's, `run_fit_engine_version`; before 289
  `inputs.settings.fitRecord.engineVersion`) is in [first affected, fixed
  in), compared numerically (`engine_version_key`), and queues each owner
  (project owner or team admin) with a confirmed, unsuppressed address.
- **What an erratum reaches** (issue #974, `errata/reach.ts`, no SQL of its
  own): read under the recipient's RLS when the email is built, grouped by
  engine: `model_run` (`from_scenario`, `inputs.scenario.ownedNodeIds`, the
  scenario's `status`, `run_fit_engine_versions`), `run_uncertainty` (paired
  or not, and its baseline's engine), `assessment`, `seasonal_outlook` and
  `outlook_publication` (completed ones, by their own `engine_version`), and
  `evidence_pack` (its engine, its scenario run's, issued or not).
- **`app_erratum_notice_claim`**, **`app_erratum_notice_finish`**,
  **`app_purge_erratum_notices(age ≥ 30 days)`**: as pack notices'.
- Guards: `errata/notices.db.test.ts`, the catalogue (`READ_ONLY`,
  `APP_USER_ON_DELETE`: cascade), `auth/personal-data.security.db.test.ts`
  (`USER_FK_COVERAGE`: the `erratumNotices` section).

### Licence record (161_licence_record.sql)

[evidence-pack.md § Retention](./evidence-pack.md#retention). Columns on
`project` and `team`; provisional position (pre-counsel research,
2026-10-01).

- **`project.licence_outcome`** (NULL, or since 233 the authority's words,
  D14: `licence_issued`, `licence_refused`, `application_rejected`,
  `not_considered`, plus `application_withdrawn`, which the authority
  doesn't decide; 161 said `granted`, `refused`, `withdrawn`, and 233 mapped
  them), `licence_outcome_on`, `licence_expires_on` (exactly when
  `licence_issued`, not before the decision), `licence_outcome_reason`;
  **`record_closes_on`** (generated: expiry or the outcome's date + 3
  years); **`record_review_due_on`** (set
  by `licence_record_start` when the project first issues a pack or
  nominates a run, + 5 years; backfilled for existing projects); the tick's
  bookkeeping `record_reminders_sent` (0–3), `record_reminded_at`,
  `record_close_notified_at`. Two partial indexes serve the tick.
- Written only through **`app_set_licence_outcome`** (233 took 161's three
  words too and stored the new ones, for a backend released before it;
  303_contract_licence_words_acts_for dropped them, so an old word fails
  the column's CHECK) and
  **`app_confirm_licence_record`** (SECURITY DEFINER, owners) and the
  tick's **`app_licence_record_due(limit)`** (marks and returns the due
  notices with the owners to tell); `licence_record_guard` and
  `licence_record_insert_guard` refuse `water_app`'s own writes of these
  columns (`project_update` lets an editor update the row).
- **`team.public_records`**, **`team.records_disposal_confirmed_on`**: set
  by the operator as the schema owner (`team_public_records_guard` refuses
  `water_app`). For such a team `app_user_pseudonymise` leaves the audit log
  of its projects as it is, and `project_public_records_guard` /
  `team_public_records_guard` refuse deleting its projects or the team, and
  moving a project out of it, until the disposal is confirmed
  (`app_project_public_records`).
- Guards: `licence/licence-record.db.test.ts` (161's words refused since
  303), `db/migration-233.db.test.ts` (161's words mapped, dates kept).

### Allocations (038_allocations.sql, 103_allocation_conditions.sql)

Roadmap WP-3.10, [allocations.md](./allocations.md). Registered and licensed
water-use volumes per farm or water user.

- **`allocation_source`**: an imported file. `id`, `project_id` (→ `project`,
  cascade), `kind` (`warms_extract` | `csv` | `demo`; `demo`, 315: invented
  registered users an editor loaded through `POST …/allocations/demo`, so
  `DELETE …/allocations/demo` removes exactly the rows whose source it is),
  `file_name` (1–255), `sha256`
  (hex of the file's UTF-8 text), `reference` (≤ 500), `imported_by` (→
  `app_user`, `SET NULL`), `imported_at`. Unique `(project_id, sha256)`: a
  file is imported once per project (the index also covers the project key).
  Deleting a source deletes its allocations (undo an import).
  `allocation_source_warms_reference` (162): a `warms_extract` has a
  non-blank `reference`, how it was obtained (the DWS or CMA letter or
  terms; rows from before 162 without one read "Not recorded (imported
  before the reference was required)").
- **`allocation`**: `id`, `project_id`, `source_id` (NULL = typed into the app;
  composite key `(source_id, project_id)` → `allocation_source (id,
  project_id)`, cascade, so a source is always the same project's), `node_id`
  (→ `node`, `SET NULL`; NULL = not matched yet), `registration_no` (≤ 100),
  `property_ref` (≤ 200), `authorisation` (`registration` | `licence` |
  `general_authorisation` | `schedule_1` | `existing_lawful_use_claimed` |
  `existing_lawful_use`; the last is verified under s35, the claimed value
  isn't; 136, issue #281), `purpose` (`irrigation` |
  `domestic` | `livestock` | `industry` | `mining` | `municipal` | `other`),
  `water_source` (`surface` | `groundwater`), `volume_m3_year` (≥ 0, < 10¹²),
  `storage_m3` (optional), `valid_from` / `valid_to` (dates, from ≤ to),
  `reference` (≤ 500), `created_at`, `updated_at`. No names. Indexes cover
  every key. Licence conditions (103, issue #72): `months smallint[]` (the
  calendar months 1–12 the use may happen in, 1–12 of them, no NULLs; NULL =
  none stated), `max_rate_m3s` (≥ 0, < 10⁶; NULL = none stated) and
  `conditions jsonb` (an array of at most 20 strings, `[]` by default; the API
  checks each is 1–500 characters). Recorded and shown; the engine doesn't
  apply them yet. `water_use` (142, issue #72): the NWA s21 water use, `21a`
  (taking water, the default and every row before 142) or `21b` (storing
  water: a dam's registered storage only); `allocation_storage_only_check`
  holds a `21b` row to `volume_m3_year = 0`, a `storage_m3` and `surface`
  water, so it can never be read as a take. WARMS registers per water use, so
  a dam arrives as its own 21(b) row. `irrigated_area_ha` (244): the
  irrigated area the authorisation registers, ha (0 to < 10⁷; NULL = none
  stated, every row before 244); `allocation_irrigated_area_take_check` keeps
  it to a `21a` row, since on a dam's row it would be counted again beside
  the property's take. Never a model input: runs don't carry it, and changing
  it leaves `project.updated_at` alone.
- **`allocation_holder`**: `allocation_id` (primary key; composite key
  `(allocation_id, project_id)` → `allocation`, cascade), `project_id`,
  `user_display` (1–200). The registered user's name, in its own table so RLS
  can hide it (decision D3 (b), pending legal advice).
- **Triggers.** `allocation_same_project` (the node is the project's);
  `allocation_node_check` (`SECURITY DEFINER`: the node is a `farm` or `user`,
  and it stamps `updated_at`); `node_unmatch_allocations` (a node that becomes
  a gauge leaves its allocations unmatched, as a deleted node does).
- **RLS.** `allocation_source`: `SELECT` viewer, writes editor.
  `allocation`: `SELECT` editor, or a viewer while
  `project.allocations_viewer_units` is true (`allocation_select`, redefined
  in 162 through the definer `app_allocations_viewer_units`; decision D3,
  provisional position, pre-counsel research 2026-10-01), writes editor;
  `allocation_select_farmer` lets a farmer read the allocations on
  their linked farms (`app_farm_nodes`, the catalogue guard's farmer-aware
  policy). `allocation_holder`: `SELECT` editor, or a farmer for an allocation
  on their own farm; **viewers read no names**; writes editor. `water_app` has
  `SELECT, INSERT, UPDATE, DELETE` on all three.
- **One rule for who reads them (231, #523 G6).** `allocation_select` and
  `allocation_holder_select` read `app_reads_allocation_units(project)` and
  `app_reads_allocation_holders(project)` (`SECURITY DEFINER`, the current
  user), which ask the internal `app_user_reads_allocation_units(project,
  user)` and `app_user_reads_allocation_holders(project, user)` (invoker's
  rights, closed to `water_app`, as `app_authority_member`, 230). Their first
  line: a member acting for the responsible authority (`app_authority_member`)
  always reads every row and name; then an editor or owner; then (rows only) a
  viewer with the switch on. `app_audit_subject` (190), `report_enqueue`'s
  `with_volumes` (218) and the API read the same functions;
  `app_allocation_units_readers(project)` lists the members who read each
  row, for a viewer or above (who a report with volumes is emailed to).
  Since 235 both policies ask once per query, not once per row: `project_id
  IN (SELECT p.id FROM project p WHERE app_reads_allocation_units(p.id))`
  (the holder policy likewise, and its farmer branch an uncorrelated `IN`
  over `allocation`). The subquery reads `project` under the user's RLS
  (viewer or above), which every reader the rule admits is, so who reads
  what is unchanged; 231's per-row form cost ~5× at the 5,000-row cap
  (`allocations/allocations.db.perf.test.ts`, under 250 ms for an editor, a
  viewer with the switch on and the authority's member; measured ~100 ms).
- **Viewers' switch and totals (162).** `project.allocations_viewer_units`
  (default false) is set only through `app_set_allocations_viewer_units`
  (`SECURITY DEFINER`, owners; `allocation_viewer_units_guard` refuses
  `water_app` writing it). `app_allocation_volumes(project)` (`SECURITY
  DEFINER`, any member viewer and up) returns the rows behind a viewer's
  totals, per water source held by at least 5 registered users (distinct by
  the holder's name ignoring case and spacing, else a name another row of the same unit carries, else the unit, else the row):
  water source, holder count, node, volume, storage, water use, validity;
  never a name, number or property. The API sums them (`allocations/viewerUnits.ts`).
  Since 219 each row also carries `holder`, a salted key (`md5` of the
  project's random salt in `allocation_holder_salt` and the holder key;
  the salt is made with the project, owner-only, never leaves the
  database), so the API gives a sum only when the rows in it (in force
  today) are 5 or more holders' and none dominates it (#523 G/O).
  `run_allocation_holder` (owner-only, 219) keeps each run's rows' keys as
  they were when it was stored (trigger `model_run_allocation_holders` on
  `model_run` insert; `gone` for a row no living holder had; existing runs
  filled by 219 from the rows then living), with each row's `authorisation`
  then since 226 (NULL for a row with no living row; existing runs filled by
  226 from the rows then living; not reset on erasure, it isn't personal
  information), read through `app_run_allocation_kinds(project, run, ids)`
  (`SECURITY DEFINER`, viewer and up, the same run rule; no volume, no
  holder) for the headline board's mix as at the baseline (#523 G2), and
  `app_run_allocation_holders(project, run, ids)` (`SECURITY DEFINER`,
  viewer and up) returns the keys of the given rows of one run, no volume:
  the evidence report's § 5 gate and the authorised mix count holders by
  them, the same for every reader, and only for a run the caller can read
  (`model_run_select`'s rule, #523 N/P). When a holder's name leaves the
  project (its last `allocation_holder` row with that name deleted or
  renamed), trigger `allocation_holder_erased` resets the runs' frozen keys
  of it to `gone` (POPIA erasure; the lookup is indexed,
  `allocation_holder_norm_idx` on `(project_id, allocation_holder_norm(user_display))`,
  about 70 ms locally to undo 2 500 rows of a 5 000-row project). All read `app_allocation_holder_keys`
  (219, internal, not granted; one window pass per project), and 219's
  backfill computes each project's keys once and joins them to the runs, so
  its cost is the runs' allocation rows plus the projects' rows (not runs ×
  rows²).
- **No personal identifiers.** No ID-number, phone or email column exists;
  the importer refuses files that carry them ([security.md](./security.md)).
- **In every run's input** (engine ≥ 1.18.0, `runs/execute.ts`
  `allocationsForRun`): a project with allocations adds them to the model a
  run reads (`model.allocations`: id, node, source, volume, storage, validity,
  months and maximum rate, and `waterUse: '21b'` on a storage-only row only,
  so a take's input is as before 137; never `registration_no`, `property_ref`
  or the holder), read under the caller's RLS. The farm view sums a farmer's
  own farm's rows (`FarmView.registered`, issue #72). So the stored run carries them, and a
  write that changes what a run reads (create, delete, an import or its undo,
  a change to the node, source, volume, storage, water use or dates) stamps
  `project.updated_at`, as a model save does, so the Runs tab says the latest
  run is out of date.
- Guards: `backend/src/allocations/allocations.db.test.ts`,
  `conditions.db.test.ts` (the conditions' CHECKs with a positive control, a
  PATCH changing only what it sends, the run input without names) and
  `water-use.db.test.ts` (142: 21(b) rows import and store as storage only,
  ambiguous rows are refused, the CHECKs, the run input, the export round
  trip, a farmer's own registered totals with the WUA's preview as positive
  control) (positive
  controls: an editor reads names, the owner reads the rows a stranger can't,
  a farmer reads their own farm's), the catalogue tests and the route
  inventories.


### Catchment map (152_catchment_map.sql)

Issue #288, roadmap WP-3.12, [maps.md](./maps.md). GeoJSON in `jsonb`, no
PostGIS (areas and point-in-polygon are computed in `backend/src/geo`; room
is left for PostGIS when Step 4 needs cross-catchment spatial queries).

- **`geo_source`**: an imported GeoJSON file. `id`, `project_id` (cascade),
  `file_name` (1–255), `sha256`, `crs` (always `EPSG:4326`: the server takes
  WGS84 only), `imported_by` (→ `app_user`, `SET NULL`), `imported_at`.
  Unique `(project_id, sha256)`. Deleting it deletes its features; the API
  deletes it with its last feature.
- **`map_feature`**: `id`, `project_id`, `kind` (`catchment_boundary` |
  `farm_parcel` | `dam` | `gauge` | `river` | `other`), `name` (≤ 100, one
  line: `map_feature_name_one_line` refuses the engine's
  `NAME_CONTROL_CHARS`, migration 192),
  `node_id` (→ `node`, `SET NULL`; same project by `assert_same_project`; a
  parcel or dam stands for a farm or water user, a gauge for a gauge, a
  boundary or river for nothing, `map_feature_node_check`), `geometry` (GeoJSON
  geometry; CHECKs hold the type to the kind), `properties` (allowlisted
  strings), `area_m2` (the polygon's geodesic area, NULL exactly when not a
  polygon), `non_contributing_m2` (195: of `area_m2`, what drains into
  pans, when the feature was made from a delineation that looked: an
  accepted proposal's `pans`, a saved sub-catchment's or a Start or Divide
  parcel's piece; NULL when unknown, and set back to NULL by a new outline
  or a split; a CHECK keeps it between 0 and `area_m2`; [maps.md § Pans and
  the effective area](./maps.md#pans-and-the-effective-area)),
  `dam_position` (194: `on_channel` | `off_channel` | NULL, a dam
  polygon's position against its river as the editor said; NULL = not said,
  the outline decides; `map_feature_dam_position_dam` holds it to a dam
  polygon; Start and Divide place the dam by it, docs/maps.md § Start from
  the map), `source_id` (composite key → `geo_source (id, project_id)`,
  cascade; NULL = placed in the app), `created_by` (→ `app_user`, `SET NULL`),
  `created_at`, `updated_at`. At most one `catchment_boundary` per project
  (partial unique index). It is Step 2's `catchment_geometry` source for the
  feeds' polygon extraction (wiring the fetcher to it is a follow-up).
  `link_point` (273, issue #646 F9): a gauge's geometry (a Point) when it
  was linked to its node, owned by the `map_feature_link_point` trigger
  (BEFORE INSERT OR UPDATE, pinned `search_path`): set on an insert with a
  node and whenever the node changes, kept through every other update
  (whatever the statement sends), NULL for anything but a linked gauge and
  for a gauge linked before 273 (no backfill). The Map's Checks say how far
  a gauge moved since.
- **`node.area_source`** (`typed` | `map`, default `typed`) and
  **`node.area_feature_id`** (composite key `(area_feature_id, project_id)`
  → `map_feature (id, project_id)`, `ON DELETE SET NULL (area_feature_id)`):
  where a node's `area_km2` came from. `POST …/nodes/:nodeId/area-from-map`
  sets `map` and the feature; a model save that changes the area (or the
  node's kind) sets `typed` and clears the feature (`model/store.ts`).
  Deleting the feature keeps the area. With them, **`node.area_basis`**
  (195: `gross` | `effective`, NULL exactly when `area_source` is `typed`,
  `node_area_basis_map`): which of the feature's areas was taken, all of it
  or less its `non_contributing_m2`; the model save clears it with the
  source. Every area from the map before 195 was gross. Not part of the
  engine's model.
- **A copied project** (`POST /projects/:id/copy`,
  `backend/src/projects/copyMap.ts`) takes its map: every `geo_source` and
  `map_feature` the copier can read, under new ids, each feature's `node_id`
  moved to the copy's node (NULL where the copy has none) and `source_id` to
  the copied source. `imported_by` and `created_by` are NULL in the copy
  (its members may not be the original's; naming the copier would
  misattribute), the original times stay, and a linked gauge keeps its
  `link_point`. The copy's nodes keep `area_source`, `area_basis` and
  `area_feature_id` (moved to the copied feature), and the records of what
  an accepted value was read over (273: `node.map_polygon`,
  `crop_area_land_cover`, `evaporation_accepted`) copy with their
  `featureId` moved to the copied feature; a stamp naming a feature the
  copy doesn't have gets a random id, so it still reads as another outline.
  Delineation and Start proposals, dam waterbody matches and observations
  (261), observed ET (277) and data feeds stay with the original as its
  history; a copied parcel marks its unit to be read again, as a new one does.
- **`quaternary_reference`**: the dataset the quaternary lookup proposes
  from. `code` (primary key, `^[A-Z][0-9]{2}[A-Z]$`), `dataset` (the load's
  label; `synthetic` for the committed fixture, region Z), `geometry`
  (Polygon or MultiPolygon), its bounding box (`min_lon`, `min_lat`,
  `max_lon`, `max_lat`, indexed for the lookup's first pass), `area_km2`,
  `map_mm`, `mar_mm3`, `monthly_mm3` (12, Oct … Sep), `period_start`,
  `period_end`, `source` (1–500, shown with every proposed value),
  `loaded_at`; since 310 `mae_mm` (WR2012's mean annual S-pan evaporation,
  mm, above 0 and below 5000) and `evap_zone` (its WR2012 evaporation zone,
  `^[A-Z0-9]{1,8}$`), both or neither (`quaternary_reference_evaporation_pair`),
  context only. Global (no project): loaded by the operator as the schema
  owner (`pnpm import:quaternaries`), read-only to `water_app`.
- **`quaternary_evaporation`** (`310_quaternary_evaporation.sql`): WR2012's
  monthly evaporation per quaternary from its WRSM2000 network
  configurations. `dataset` and `code` (the primary key; `code` indexed),
  `span_mm` and `apan_mm` (12 each, Oct … Sep, mm, 0 to under 1000, none
  NULL; either may be NULL, not both), `span_modules`/`span_agree` and
  `apan_modules`/`apan_agree` (how many modules named it, how many give the
  row kept; 0 exactly when the row is NULL), `span_others_mm`/`apan_others_mm`
  (the other modules' annual totals), `span_files`/`apan_files` (the module
  file names, ≤ 50 each), `source` (1–500), `loaded_at`. Joined to
  `quaternary_reference` by code, with no foreign key (each is reloaded
  alone). Loaded by the operator (`pnpm import:quaternary-evaporation`,
  production kind `quaternary-evaporation`); SELECT for anyone signed in,
  read-only to `water_app` (the catalogue guard's `READ_ONLY`). Read by
  [maps.md § WR2012 evaporation by quaternary](./maps.md#wr2012-evaporation-by-quaternary).
- **`gauge_station_reference`** (`156_gauge_stations.sql`, issue #326
  B-gauge): the gauging stations the nearest-gauge proposal reads. `code`
  (primary key, a DWS station code `^[A-Z][0-9][A-Z][0-9]{3}$`, e.g.
  `A2H012`; the third character is the station type, H a river gauge),
  `name`, `river`, `lon`, `lat` (WGS84; indexed `(lat, lon)` for the
  bounding-box first pass), `catchment_km2`, `record_start`, `record_end`
  (dates; a NULL end is an open record), `dataset` (`synthetic` for the
  committed fixture, region Z; indexed), `source` (1–500, shown with every
  proposal), `loaded_at`. Global: loaded by the operator as the schema owner
  (`pnpm import:gauge-stations`), SELECT for anyone signed in, read-only to
  `water_app` (the catalogue guard's `READ_ONLY`).
- **`evaporation_station_reference`** (`274_evaporation_stations.sql`,
  issue #646 item 6): the DWS evaporation stations whose daily pan record
  the A-pan proposal reads ([maps.md § Evaporation
  stations](./maps.md#evaporation-stations)). `code` (primary key, a DWS
  weather-station code `^[A-Z][0-9]E[0-9]{3}$`, e.g. `A2E001`), `name`
  (≤ 200), `pan` (`class_a` or `symons`), `lon`, `lat` (WGS84; indexed
  `(lat, lon)` for the bounding-box first pass), `start_date` and `values`
  (the daily record, mm, `values[1]` on `start_date`, NULL for a day not
  read; 1–21 960 days, each 0–50 mm), `days_with_value` (stored with the
  record so the station list never reads the array; a CHECK keeps it within
  the record's length), `dataset` (`synthetic` for the committed fixture,
  region Z; indexed), `source` (1–500, cited in every revision that uses
  the station), `loaded_at`. Global: loaded by the operator as the schema
  owner (`pnpm import:evaporation-stations`), SELECT for anyone signed in,
  read-only to `water_app` (the catalogue guard's `READ_ONLY`). Accepting a
  station writes no row of its own: it is a settings revision (and, for a
  Class-A pan, an `evap_apan_mm` series named `DWS <code>`). Production
  never loads it until DWS's permission covers evaporation records.
- **`gazetteer_reference`** (`225_gazetteer.sql`, issue #523 C5): the
  named places the Map's search finds after the map's own layers
  ([maps.md § Search](./maps.md#search)). Keyed `(dataset, place_id)`
  (GeoNames' geonameid); `name` (1–200, one line), `search_name` (the name
  folded by `geo/gazetteer.ts` `searchKey`: lower case, accents and
  punctuation dropped; a trigram GIN index, `pg_trgm`, on `' ' ||
  search_name` serves the search's word-start test, one `LIKE '% ' || word
  || '%'` per word, so a search never reads the whole table; 225 creates the
  `pg_trgm` extension, trusted like 001's `citext`),
  `feature` (GeoNames' class and code, `P.PPL`, `S.FRM`), `admin1` (the
  province code, `''` when not given; a neighbour's is its own country's),
  `country` (236: GeoNames' ISO 3166 code, `ZA` or one of the six neighbours
  `BW`, `LS`, `MZ`, `NA`, `SZ`, `ZW`, a CHECK holding it to the loader's
  list; default `ZA`, which every place loaded before 236 is), `alt_names`
  (237: `text[]`, the place's alternate names as GeoNames publishes them,
  only those the loader keeps: Latin script, no codes or links, at most
  200; default `{}`), `alt_search` (237: the same names folded by
  `searchKey`, in the same order, joined by `' | '`, which no folded name
  contains; a CHECK holds the two to the same count; a second trigram GIN
  index on `' ' || alt_search` serves the alternate names' word-start test,
  the two indexes a BitmapOr on this one table; default `''`), `population`
  (237: GeoNames' population, `bigint`, ≥ 0, 0 where it gives none; ranks a
  larger place first), `lon`, `lat`, `dataset` (`synthetic`
  for the committed fixture), `source` (1–500, the credit shown with every
  match), `loaded_at`. Global: loaded by the operator as the schema owner
  (`pnpm import:gazetteer`, or a production load of kind `gazetteer`),
  read-only to `water_app` (the catalogue guard's `READ_ONLY`). Its read
  policy is `USING (true)`, like `language`'s, not "a user is set": a
  policy's condition runs before a non-leakproof one of the query, and `LIKE`
  isn't leakproof, so that policy kept the search off its index (a read of
  every row). The data is public; who may search is the route's check. Migration 225 also adds `gazetteer` to
  `reference_load`'s kinds.
- **RLS**: viewers read `geo_source` and `map_feature`, editors write. A
  farmer or contributor reads the boundary, gauges and rivers and the
  features tied to their own linked nodes (`app_farm_nodes`), never another
  farm's; no route serves them yet. `quaternary_reference` is readable by
  anyone signed in (public reference data) and written by no app role.
  Covering indexes on every foreign key.
- **`dam_register_reference`** (`157_dam_register.sql`, issue #326 B-dams,
  [maps.md § Dams from the register and the map](./maps.md#dams-from-the-register-and-the-map)):
  the register of dams the dam proposals read. `register_no` (primary key,
  1–20, the register's "No of dam"; the fixture's are `Z…`), `dataset` (the
  load's label; `synthetic` for the committed fixture), `name`, `river`,
  `farm`, `lon`, `lat` (WGS84; indexed `(lat, lon)` for the 1 km box),
  `capacity_m3` (the register's thousands of m³, converted), `wall_height_m`,
  `surface_area_m2` (when the source publishes it; the DSO list doesn't),
  `completion_year`, `source` (1–500, shown with every proposal),
  `loaded_at`. Global, loaded by the operator as the schema owner
  (`pnpm import:dam-register`), readable by anyone signed in, written by no
  app role, like `quaternary_reference`. A capacity or full-supply area
  accepted from it (or from a dam polygon's `area_m2`) is stored in
  `node.dam_capacity_m3` / `node.dam_area_full_m2` like a typed one; its
  provenance is the model revision's reason (no column on `node`).
- **`delineation_proposal`** (`175_delineation.sql`, issue #326
  B-delineate, [maps.md § Delineation](./maps.md#delineation)): a catchment
  the DEM proposed upstream of a clicked point, and the editor's decision.
  `id`, `project_id` (cascade), `status` (`proposed` | `accepted` |
  `rejected` | `superseded`; at most one `proposed` per project, partial
  unique index), `click_kind` (`outlet` | `dam_wall`), `click_lon`,
  `click_lat`, `outlet_lon`, `outlet_lat` (the snapped outlet),
  `snap_distance_m`, `geometry` (a GeoJSON Polygon, checked by
  `geo/geojson.ts`), `area_m2` (geodesic), `cells`, `cell_size_m`, `zoom`,
  `window_cells`, `dataset` (1–200, the DEM's label), `dataset_fingerprint`
  (16 hex: SHA-256 of the archive's header and root directory),
  `method` (1–1000), `method_version` (`delineate-1`, `delineate-2` since issue #374, `delineate-3` for confluences, `delineate-4` for the snap radius measured from the exact click, issue #387, `delineate-5` for clicks on the DEM's own channels, the wider offer from a gully and the reach's area at the click, `delineate-6` for the windows placed over the catchment and grown for a river they cut, and no data as the data's edge, `delineate-7` for keeping a click beside a confluence on its river's side of the DEM's junction, issue #390, `delineate-8` for 5's and 7's rules together, `delineate-9` for the pans, `delineate-10` for 6's and 9's together, `delineate-11` for a head reach's upper end's area read from the DEM, `delineate-12` for the pans' cross-check against the river network and the dams, `delineate-13` for the outlet on the terrain channel nearest the click within 150 m, the mapped river network no longer used to place it and the reach, confluence and junction rules of 2–11 retired, issue #472), `pans` (193: jsonb, under 20 KB, `{ nonContributingM2, count, largest[≤ 5], onRiver?, method }`, what of the catchment drains into pans, reported and never taken out of `area_m2` or the polygon; from delineate-12 `onRiver: { count, largest[≤ 5] }`, the depressions found to be storage on a river and not counted; NULL before delineate-9; [design/delineation.md § Pans](./design/delineation.md#pans)), `feature_id`
  (composite key → `map_feature (id, project_id)`, `ON DELETE SET NULL
  (feature_id)`; set only when accepted), `created_by`, `decided_by` (→
  `app_user`, `SET NULL`), `created_at`, `decided_at` (set exactly when
  accepted or rejected). RLS: viewers read, editors insert, update and
  delete all but an accepted one (the route prunes superseded and rejected
  rows past the newest 50 a project; accepted ones stay as their features'
  provenance, 185). Every column but the decision's never changes (what
  was proposed, its project; `created_by` only cleared with its account),
  and an insert's `created_by` is the signed-in user
  (`delineation_proposal_final`, SECURITY DEFINER since 185). No node
  column, so farmers never read it. Covering indexes on every foreign key.
- **`delineation_request`** (`191_delineation_request.sql`,
  [design/delineation.md § Where it runs](./design/delineation.md#where-it-runs)):
  a click handed to the background worker, too large for the request (or
  sent there with `background`), and what came of it. `id`, `project_id`
  (cascade), `job_id` (→ `job`, `SET NULL` when the 30-day purge takes it),
  `status` (`queued` until the job writes the outcome, `proposed`,
  `refused`, or `superseded` by the same editor's next click),
  `click_kind`, `click_lon`, `click_lat`, `keep_point`, `from_window` (the smallest window the
  job tries), `aim` (jsonb ≤ 300 bytes: where the request's last window
  cut the catchment, `{ zoom, box, cut }`, so the job's first window is
  placed over it; null when the request asked for the background at once),
  `proposal_id` (composite key → `delineation_proposal (id,
  project_id)`, `ON DELETE SET NULL (proposal_id)`; that table gained the
  `UNIQUE (id, project_id)` for it), `refusal_code`, `refusal`, `larger`
  (the channel a `larger_channel` refusal offers),
  `created_by` (→ `app_user`, `SET NULL`), `created_at`, `finished_at`
  (set exactly when it leaves `queued`). RLS: viewers read, editors
  insert (as themselves), update and delete; the job writes the outcome as
  the editor who queued it. A finished request never changes but for its
  two links clearing (`delineation_request_final`, latest 211). Migration
  211 (issue #476) dropped `reach` (the river picked at a confluence) and
  `check_note` (the river-network check sentence), unused since issue
  #472 took the confluence question and `checkNote` away. The route keeps the
  newest 20 finished a project. `job.kind` accepts `delineate`, and
  `app_cancel_job` (latest 191) cancels a waiting one as well as `yield`.
  `app_release_job` (191, the worker's own call) puts a claimed job back to
  `queued` 120 s on, giving back the attempt its claim counted: a delineate
  job the tick had too little time left for (never a failure, no backoff).
  **Migration 272** (#646 item 3) lets a request be a Start or Divide plan
  instead of a click: `plan_kind` (`start` | `divide`) and `plan_body`
  (jsonb ≤ 16 KB: the editor's request body as sent), with the click
  columns nullable and a check that a row is exactly one of the two;
  `plan_proposal_id` (the `start_proposal` the job made, with `proposed`)
  and `fallback_proposal_id` (a Start's proposal without the order, made
  at once, that the routed one replaces while open; a Divide has none),
  each a composite key → `start_proposal (id, project_id)`, `ON DELETE SET
  NULL` of its own column (that table gained `UNIQUE (id, project_id)`),
  each with a covering index. `refusal_code` also takes `off_channel` and
  `map_changed` (a plan's feature gone before the job read the map), and
  `delineation_request_final` (latest 272) compares the plan columns too.
  **Migration 413** (`413_rls_sweep_closes.sql`): a request's `id`,
  `project_id`, `created_by` and `created_at` are fixed from the insert,
  queued or not, so an editor of two projects can't move a queued request
  or name someone else as who queued it; `created_by` changes only when its
  foreign key clears it. The function is SECURITY DEFINER now, as 185 made
  the proposals', so app_user's RLS can't hide a live account from that check.
  The click views never show a plan, nor the plan view a click.
- **`start_proposal`** (`178_start_proposal.sql`, issue #326 C3,
  [maps.md § Start from the map](./maps.md#start-from-the-map)): a model
  proposed for an empty project from its map, and the editor's decision.
  `id`, `project_id` (cascade), `status` (`proposed` | `applied` |
  `discarded` | `superseded`; at most one `proposed` per project, partial
  unique index), `plan` (jsonb, under 4 MB: the units, their sub-catchments'
  areas and outlines, the order, the rest of the catchment, the outlet, the
  warnings; a dam marked on or off its river, 194, its `damShares`;
  `start.ts` `StartPlan`), `from_dem`, `dataset` and
  `dataset_fingerprint` (both set exactly when `from_dem`), `method` (1–1000: each placement rule that ran defined once, or, when nearly every kind ran at once and that would pass 1 000 characters, named by the method version instead, `fitMethod`),
  `method_version` (`start-2`, `start-3` since issue #374, `start-4` for confluences, `start-5` for the snap radius measured from the exact point, issue #387, `start-6` areas from the cells, `start-7` Start and Divide placing each point as Delineate does and recording its `placement` in the plan, `start-8` for keeping a point beside a confluence on its river's side of the DEM's junction, issue #390, `start-9` for `delineate-5`'s rules reaching them: a point on the DEM's own channel stays on it, a gully snap offered the reach's channel out to 2.5 km, the reach's area at the point, `start-10` for a dam polygon whose outline only clips a much larger channel placed at its own outflow, and no `unmatched` on a click cut at the window, `start-11` what drains into pans reported in the plan: `plan.pans`, each unit's `nonContributingM2` and `totalNonContributingM2`, `plan.rest.nonContributingM2`, `start-12` the windows grown for a river cut at the outlet and placed over the catchment, and a cut click's `unmatched` kept unless its reach is larger than the routed square, `start-13` for `delineate-11`'s head reach reaching them, `start-14` the pans' cross-check: storage on a river listed in `plan.pans.onRiver` and not counted, `start-15` for `delineate-13` reaching them: every point and the outlet on the terrain channel nearest it within 150 m, an outlet with none refused and another point dropped, the mapped river's rules of `start-3`, `-4`, `-7` to `-9`, `-12` and `-13` retired, issue #472; plans stored before it can still hold `placedBy` `matched` or `junction` with `reach` and `unmatched`; `start-16` for the units following the user's boundaries, #523 C1: a unit is a polygon on the map (`role: 'unit'`, its boundary's area, `placedBy: 'unit'` at its most-drained cell, `demAreaM2` the elevation model's check), the dams and abstraction points inside it its `members` (composite dam, river pump; `plan.rest.members` for those in none), never units, no `damShares`; the decision's `boundaryId` names the boundary linked as a unit's area; plans stored before it with a unit of `role` `dam` or `abstraction` can't be applied), `mode` (`start` | `divide`, 182: a
  division of a model that has nodes, always `from_dem`; never changes),
  `decision` (jsonb, set exactly when
  `applied`: the ticks, `upstreamToDam` on a unit with `damShares`, the
  node and parcel ids, the revision),
  `created_by`, `decided_by` (→ `app_user`, `SET NULL`), `created_at`,
  `decided_at` (set exactly when applied or discarded). The plan, the mode
  and every other column but the decision's never change (185: dataset,
  method, project; `created_by` only cleared with its account, and set to
  the signed-in user on insert), and a decision is final
  (`start_proposal_final`, SECURITY DEFINER since 185). RLS: viewers read,
  editors insert, update and delete all but an applied one (the route
  prunes superseded and discarded rows past the newest 50 a project). What apply makes is
  ordinary model data: nodes, `farm_parcel` features linked to them (with
  the piece's `non_contributing_m2`), and `node.area_source = 'map'` with
  its `area_basis` for a ticked area; the decision records each taken
  area's `areaBasis` (195; absent on decisions before it, gross). A division's plan
  (`divide.ts` `DividePlan`) also keeps each node's values when proposed
  (`current`), which apply checks before replacing one. No node column, so
  farmers never read it.
- **`river_reference`** (`171_river_network.sql`, issue #345,
  [maps.md § River network](./maps.md#river-network)): the river network
  the Map tab's River network layer draws and proposes rivers from. Primary
  key `(dataset, reach_id)` (the load's label, `synthetic` for the committed
  fixture; the source's own reach id, HydroRIVERS' `HYRIV_ID`), `name` (''
  when the source names none; one line, `river_reference_name_one_line`,
  migration 192, since a reach added to a project carries it), `strahler` (1–15), `upstream_km2`,
  `length_km`, `discharge_m3s` (each NULL when not given), `endorheic`
  (migration 196: HydroSHEDS' `ENDORHEIC`, true in a basin draining to an
  inland sink, false when the reach reaches the sea, NULL when not given or
  loaded before 196; read by the delineation's pans cross-check,
  `delineation/panReference.ts`), `geometry`
  (LineString or MultiLineString), its bounding box (`min_lon`, `min_lat`,
  `max_lon`, `max_lat`, indexed for the layer's bbox query), `source`
  (1–500, copied into every reach added to a project), `loaded_at`. Global,
  loaded by the operator as the schema owner (`pnpm import:rivers`),
  readable by anyone signed in, written by no app role (the catalogue
  guard's `READ_ONLY`). A reach added to a project is an ordinary
  `map_feature` of kind `river`, its source in `properties.description` and
  `river-network:<dataset>:<reach_id>` in `properties.ref` (how the layer
  knows it is on the map, and how the add refuses a second copy); no new
  column.
- **`cropland_dataset`** and **`cropland_cell_reference`**
  (`173_cropland_reference.sql`, issue #326 B-landcover,
  [maps.md § Cultivated area from land cover](./maps.md#cultivated-area-from-land-cover)):
  the land-cover grid the planted-area proposals read. A dataset row:
  `dataset` (primary key, 1–50; `synthetic` for the committed fixture),
  `source`, `version`, `method` (the counting in words), `attribution`,
  `cell_deg`, `classes` (the product's class codes counted as cultivated),
  `loaded_at`. A cell row: `dataset` (cascades with it), `row_idx`, `col_idx`
  (the cell with south-west corner `col_idx × cell_deg`, `row_idx × cell_deg`;
  primary key `(dataset, row_idx, col_idx)`, also a polygon's range lookup)
  and `fraction` (0 < f ≤ 1, the share of the cell that is cropland). Only
  cells with cropland are stored. Global, loaded by the operator as the
  schema owner (`pnpm import:land-cover`), readable by anyone signed in,
  written by no app role.
- **`crop_type_dataset`** and **`crop_type_cell_reference`**
  (`259_crop_type_reference.sql`, issue #604 R5-D,
  [maps.md § Orchards and vines from SANLC](./maps.md#orchards-and-vines-from-sanlc)):
  the orchard and vine grid the planted-area proposals show beside the land
  cover. A dataset row: `dataset` (primary key, 1–50; `synthetic` for the
  committed fixture), `source`, `version`, `baseline_version` (the earlier
  edition new plantings are counted against; null without one), `method`,
  `attribution`, `cell_deg`, `orchard_classes` and `vine_classes` (SANLC: 32
  and 33), `loaded_at`. A cell row: `dataset` (cascades with it), `row_idx`,
  `col_idx` (primary key `(dataset, row_idx, col_idx)`, as the land cover's,
  also covering the foreign key), and the shares `orchard`, `vine`,
  `new_orchard` and `new_vine` (each 0–1, a new share at most its layer's,
  orchard + vine above 0 and at most 1). Only cells with an orchard or a
  vine are stored. Global, loaded by the operator as the schema owner
  (`pnpm import:crop-types`), readable by anyone signed in, written by no app
  role. Empty in production until SANLC's terms are recorded (the load is
  refused, `geo/referenceLoad.ts`). An area used from it is recorded in
  `crop_area_land_cover` below, its `method` naming the class.
- **`crop_area_land_cover`** (`174_crop_area_land_cover.sql`): where a
  planted area accepted from land cover came from. Primary key
  `(node_id, crop_id)`; `project_id`, `area_m2` (the value accepted),
  `dataset`, `source`, `version`, `method` (copied from the dataset then, so
  a reload doesn't rewrite what was cited), `basis` (`unit` or `parcel`),
  `feature_name` (the parcel, for `parcel`), `layer` (259: `orchard` or
  `vine` for an area from the crop-type grid, null for the land cover's),
  `accepted_at`. Not keyed to
  `crop_area`, which a model save rewrites whole: it is current while
  `crop_area.area_m2` equals `area_m2`, and goes with its project, unit or
  crop. Viewers read, editors write, same-project trigger on `node_id` and
  `crop_id`, covering indexes on `project_id` and `crop_id`. Farmers don't
  read it (the catalogue guard's `FARMERS_NEVER_READ`).
  `polygons` (273, issue #646 F7): the polygons the area was summed over,
  `[{ featureId, updatedAt, areaM2 }]` as they stood (1–500 of them, no
  foreign key: a record of what was read); NULL from before 273.
- **`evaporation_dataset`** and **`evaporation_cell_reference`**
  (`180_evaporation_reference.sql`, issue #326 B-evap,
  [maps.md § Evaporation from the map](./maps.md#evaporation-from-the-map)):
  the evaporation grid the Settings proposal reads. A dataset row: `dataset`
  (primary key, 1–50; `synthetic` for the committed fixture), `kind` (`et0`,
  FAO-56 reference ET, proposed as GR4J's monthly PE; `apan`, Class-A pan,
  proposed as the A-pan row; 316 added `span`, Symons pan, and 318 removed
  it again, since the WRC Atlas has no S-pan grids, issue #738; 318 stops
  with an error if any `span` row remains), `source`, `version`, `method` (the
  summarising in words), `attribution`, `first_year` and `last_year` (the
  years the means average; since 317 (issue #755) both null for an A-pan
  grid whose source states no period, such as the WRC Atlas's, with
  `evaporation_dataset_period_check` keeping them both set or both null and
  a reference-ET grid always dated), `cell_deg`, `origin_lon` and `origin_lat` (0 ≤
  origin < cell: dPET's cells are centred on whole tenths, so their corners
  sit 0.05° off), `loaded_at`. A cell row: `dataset` (cascades with it),
  `row_idx`, `col_idx` (the cell with south-west corner `origin_lon + col_idx
  × cell_deg`, `origin_lat + row_idx × cell_deg`; primary key `(dataset,
  row_idx, col_idx)`, also a polygon's range lookup) and `monthly_mm` (12
  mean monthly totals, mm, Oct … Sep, each 0–1000). Only cells with a value
  are stored. Global, loaded by the operator as the schema owner (`pnpm
  import:evaporation`; in production `load-reference.yml` through the
  migrate Lambda, deployment.md § Reference datasets: reference ET and one
  A-pan grid, the WRC Atlas's modelled `Atlas-Apan-2007`), readable by anyone signed in, written by no app role.
- **`rain_map_dataset`** and **`rain_map_cell_reference`**
  (`207_rain_map_reference.sql`, [maps.md § MAP grid](./maps.md#map-grid)):
  the mean annual precipitation grids the Map tab's WAAS 2007 MAP and CCWR
  MAP layers draw (one dataset each) and the units' MAP is proposed from. A
  dataset row: `dataset` (primary key, 1–50; `synthetic` for the committed
  fixture), `source`, `version`, `attribution`, `cell_deg`, `origin_lon` and
  `origin_lat` (0 ≤ origin < cell), `cell_count` (the cells the load wrote,
  so a request never counts a 100 m grid's millions of rows), `loaded_at`. A cell row: `dataset`
  (cascades with it), `row_idx`, `col_idx` (the cell with south-west corner
  `origin + index × cell_deg`; primary key `(dataset, row_idx, col_idx)`,
  also a view's range lookup) and `map_mm` (0–20 000). A cell not listed has
  no value. Global reference data: RLS lets any signed-in user read it,
  water_app is granted SELECT only, and `pnpm import:map-grid` writes it as
  the schema owner; in production `load-reference.yml` through the migrate
  Lambda, for the allowed datasets (`WAAS-SWCape-2007`, issue #560, and the
  WRC Atlas's `Lynch-2004`, 2026-11-08; deployment.md § Reference datasets), and migration 238 adds `map-grid` to
  `reference_load`'s kinds.
- **`soil_dataset`** and **`soil_cell_reference`** (`268_soil_grid.sql`,
  issue #622, [maps.md § Soil water capacity](./maps.md#soil-water-capacity)):
  the soil water capacity grid the regional GR4J prior reads. A dataset
  row: `dataset` (primary key, 1–50; `synthetic` for the committed
  fixture), `source`, `version`, `method` (the computation in words),
  `attribution` (SoilGrids 2.0's and iSDAsoil's), `cell_deg`, `origin_lon`
  and `origin_lat` (0 ≤ origin < cell), `loaded_at`. A cell row: `dataset`
  (cascades with it), `row_idx`, `col_idx` (keyed as the evaporation grid's;
  primary key `(dataset, row_idx, col_idx)`, also a polygon's range lookup),
  `pawc_mm` (root-zone plant-available water capacity, 0–1000) and
  `root_depth_cm` (min(200, the depth to bedrock), over 0). A cell not
  listed has no value. Global reference data: any signed-in user reads it,
  water_app is granted SELECT only; `pnpm import:soils` or a production
  `load-reference.yml` load (kind `soils`) writes it as the schema owner.
- **`gr4j_donor_dataset`** and **`gr4j_donor`** (`269_gr4j_donors.sql`,
  issue #622, [model.md §2.10m](./model.md)): the calibrated donor basins the
  regional prior is built from. A dataset row: `dataset` (primary key;
  `synthetic` for the committed donors), `source`, `version`, `method` (the
  fit and the donor criteria in words), `attribution` (GRDC-Caravan's and
  HydroATLAS's), `engine_version` (the engine that fitted them),
  `donor_set_sha256` (of the engine's `donorSetCanonical`, which a prior's
  fit record will name), `loaded_at`. A donor row: `dataset` (cascades),
  `basin_id` (GRDC-Caravan's gauge id; primary key `(dataset, basin_id)`),
  `lon`, `lat`, `area_km2`, the HydroATLAS attributes in plain units
  (`aridity` P/PET, `map_mm`, `slope_deg`, `clay_pct`, `sand_pct`,
  `forest_pct`, each nullable), `dor_pct` (regulation, a CHECK holds it
  under 5), `pawc_mm` (nullable), `flow_years` (a CHECK holds it at 8 or
  more), `x1`–`x4` (GR4J's hard bounds) and `kge_fit`, `kge_validation`
  (nullable). Every number is double precision, so the donors read back are
  the values the SHA-256 was taken of. No flow is stored. Global reference
  data, read and written as the soil grid is (`pnpm import:gr4j-donors`,
  kind `gr4j-donors`). `362_gr4j_donor_diagnostics.sql` adds two
  diagnostics `fit-donors.ts` computes, both nullable so earlier loads stay
  valid, and neither in the SHA-256: on the dataset, the flow-space
  leave-one-out score, `loo_flow_kge` (median KGE′ of the prior's p50s on
  each held-out donor), `loo_flow_kge_fit` (median KGE′ of the same donors'
  own fits on the same days) and `loo_flow_n` (at least 3), all set or all
  null (a check); on the donor, `at_bound` (`text[]` of `x1:low` …
  `x4:high`, a check holds the values: the free parameters its fit left
  within 1 % of a typical bound; `'{}'` none, null not recorded).
- **`evaporation_accepted`** (`181_evaporation_accepted.sql`): where an
  evaporation row accepted from the map came from. Primary key
  `(project_id, target)`, `target` `pe` (GR4J's monthly PE) or `apan` (the
  A-pan row), matching `kind` (`et0` or `apan`; a check); `monthly_mm` (the
  12 values written), `dataset`, `kind`, `source`, `version`, `method`
  (copied from the dataset then), `coverage` (the share of the boundary with
  values), `accepted_at`. Not keyed to the settings, which a save rewrites
  whole: it is current while the settings still hold `monthly_mm`, and goes
  with its project. Viewers read, editors write; no node column, so no
  same-project trigger and no farmer decision.

### Import reports (017_project_import.sql)

When a project is imported in the browser (a b023 workbook, or a project
file), the review lists the importer's **notes** and the **unmapped report**
(plan.md 1b): what it interpreted, and what it couldn't carry across as the
workbook meant. Workbooks are hand-made and have mistakes, so that list is the
audit trail of what was flagged; the hydrologist, and later a licensing
assessor, needs it long after the import. `POST /projects/import` stores it in
the import's own transaction ([api.md § Import report](./api.md#import-report)).

  `boundary` (273, issue #646 F8): the catchment boundary the values were
  summarised over, `{ featureId, updatedAt, areaM2 }` as it stood; NULL from
  before 273.
- **Columns:** `project_id` (→ `project`, cascade), `imported_at`,
  `imported_by` (→ `app_user`, `ON DELETE SET NULL` since 138, like
  `model_run.created_by`: the record stays with who imported it cleared),
  `source` (`b023-workbook` | `project-file`), `file_name` (≤ 255),
  `importer_version` (≤ 100, e.g. `workbook browser importer (web build …)`; a report from before issue #523 says `b023 browser importer`, which the Project page shows as the workbook importer),
  `notes jsonb` (`ImportNote[]`), `unmapped jsonb` (`UnmappedItem[]`), and
  `notes_omitted` / `unmapped_omitted` (items found beyond the kept 500 per
  list). CHECKs: both lists are arrays of at most 500, and together at most
  1 MiB of jsonb text (the API's own cap is 512 KB of JSON, so the CHECK is only
  a backstop). Indexes cover both foreign keys, `(project_id, imported_at DESC)`
  leading the newest-first lookup.
- **Its own table, not a `project` column.** It is written once and never
  changed, which a column on a table editors update freely can't promise (the
  grant below can); it keeps up to ~1 MB of notes off every `GET /projects`
  row; and one row per import leaves room for re-importing a workbook into an
  existing project later.
- **One row per import, no uniqueness.** Today a project is imported once, so
  it has at most one row; `GET /projects/:id/import-report` returns the newest.
  A future re-import would add rows (the newest is the current report, the rest
  its history) and needs only the trigger's same-transaction rule relaxed.
- **Written only by the import.** The `project_import_stamp` BEFORE INSERT
  trigger (`search_path` pinned; runs as the caller, so its project lookup is
  under RLS too) stamps `imported_by` and `imported_at` from the session and
  refuses (`insufficient_privilege`) unless the project was created by that user
  **in the same transaction** (`project.created_at = now()`, the transaction's
  start). A report can't be attached to, or forged onto, an existing project,
  even by its owner.
- **Append-only by privilege.** `water_app` has `SELECT` and `INSERT` only (the
  catalogue test's `APPEND_ONLY`); no update or delete policy. Rows go with
  their project. Copying a project (`POST /projects/:id/copy`) doesn't copy the
  report: the copy wasn't imported.
- **RLS:** viewers read (`project_import_select`); an owner inserts, as
  themselves (`project_import_insert`: `app_has_role(project_id, 'owner') AND
  imported_by = app_current_user_id()`). The importer is always the new
  project's owner.
- The strings are the file's (farm names, formula text): untrusted, capped by
  the API and rendered as text only ([security.md § Import reports](./security.md#import-reports)).

## Access control

### Roles

| Role | Can |
| --- | --- |
| `farmer` | Read only the farms linked to them (`farm_link`), and leave. Nothing of the model, series or runs (§ Farmers, 019/020) |
| `contributor` | An applicant (WP-3.3). What a farmer with the same links reads, plus their own applications on the published baseline and those shared with them, their runs, and the published runs' catchment series. Nothing unpublished, no other farm's inputs, no other applicant's drafts (§ Applicants, 044/045) |
| `viewer` | Read the project, its model, series, runs and members |
| `analyst` | Everything a viewer can, plus make team scenarios, run any team scenario, and edit, rebase or delete the team scenarios they made while each is a draft. Never the model, series, settings or a base run, a status move, or anything published, signed or issued (§ Analysts, 434/435) |
| `editor` | Everything a viewer can, plus change settings and model data, upload series, run the model, write a run's notes, delete runs |
| `owner` | Everything an editor can, plus add/remove members, change roles, delete the project |

Whoever creates a project becomes its first `owner`. This happens in a trigger,
atomically with the insert. A deferred constraint trigger makes sure that a
project always keeps **at least one owner**. Any member may remove themselves.
The trigger (`project_member_keep_owner`, latest 149_last_owner_lock) takes
a per-project advisory lock before it counts the owners, so two
owners leaving or being demoted at the same moment serialise: the second
waits for the first to commit, re-reads, and is refused. The member routes
lock the owner rows before their own `409` check for the same reason
(docs/security.md § Authorization).

### Analysts (434_analyst_role.sql, 435_analyst_scope.sql)

An **analyst** (issue #960) reads every project a viewer reads and runs
what-ifs on it, without changing its data or baseline. Ranked `farmer <
contributor < viewer < analyst < editor < owner`; on teams `viewer <
analyst < member < admin`, a team `analyst` mapping to a project `analyst`
in `app_project_role`, `app_member_role`, `alert_user_role`,
`alert_audience`, `pack_notice_audience`, `app_farm_access` and
`app_accept_invites`' audit subject, each by name. `434` adds the two enum
values alone (an enum value can't be used in the transaction that adds it,
as for 019 and 044); `435` adds the rest:

- **Above viewer, below editor**: every `app_has_role(…, 'viewer')` policy
  admits an analyst and every `'editor'` one refuses them, untouched.
- `scenario`: `scenario_insert_analyst` (`scenario_guard` makes it a
  `team` scenario owned by them), `scenario_update_analyst` (their own
  team scenario, `status = 'draft'` before and after, so they move no
  status), `scenario_delete_analyst` (their own team scenario; the guard
  still refuses a submitted or decided one). An editor's rights over every
  team scenario are unchanged; `scenario_alternative` keeps 298's rule.
- `model_run`: `model_run_insert_analyst`, a manual, unpinned run of a team
  scenario of the project, `created_by` themselves. `run_series` and
  `run_input_series`: `*_insert_analyst` for the rows of a scenario run they
  made in this transaction (`app_own_new_scenario_run`, 046).
  `app_store_series_blob` admits them. No update or delete of any run row.
- `app_trim_analyst_runs(project, keep)`, `SECURITY DEFINER`, granted to
  `water_app`: deletes the caller's own scenario runs (`from_scenario`)
  past their newest `keep` that nothing keeps (`app_run_kept`), and nothing
  for anyone but an analyst. The scenario run route calls it in place of
  `trimRuns` (`ANALYST_RUNS_KEPT`, 10), which would delete the project's
  oldest runs (an editor's base runs among them) and which an analyst can't
  pass anyway (`model_run_delete` needs an editor).
- Seats (323): an analyst holds none; the seat counters and guards list
  `editor`, `owner`, `member` and `admin` only.
- The delete reaches only their own **draft** that holds nobody else's work
  (another person's note or yield, any mitigation alternative or decision
  event): deleting a scenario cascades to those rows past RLS, so an analyst
  can't wipe what an editor added. `app_scenario_holds_others_work(scenario)`
  (`SECURITY DEFINER`, answering only for the caller's own scenario) reads
  them past RLS, since an editor's note to the assessors is hidden from an
  analyst. The route answers `409` first.

### Farmers (019_farmer_role.sql, 020_farm_scope.sql)

A **farmer** (roadmap WP-2.1, issue #24; design
[design/farmer-view.md](./design/farmer-view.md) §10) is a direct project
member with the role `farmer`, linked to one or more farm nodes in
`farm_link (project_id, node_id, user_id, added_by, added_at)`. A farm may
have several farmers, and a farmer several farms, in any number of projects.
Only an owner adds or changes links (`POST` / `PUT /projects/:id/farmers`,
[api.md](./api.md#farmers)).

- **The role sorts below `viewer`** (`farmer < contributor < viewer < analyst < editor < owner`).
  Every existing policy asks for `viewer` or above, so it refuses a farmer
  without being touched: a table nobody wrote a farmer policy for stays closed
  to farmers (fail closed). The backend's `requireRole` ranks it the same way,
  so every route that asks for `viewer` answers a farmer `403`. Team roles
  never map to `farmer`, and the effective role is the higher of the direct
  and the team role, so a farmer who is also in the team is simply an editor
  or viewer. `019` adds the value on its own because an enum value can't be
  used in the transaction that added it.
- **What a farmer reads** is added as extra permissive `SELECT` policies,
  ORed with the viewer ones (`020`), through `app_farm_nodes(project)` (the
  current user's linked nodes, `SECURITY DEFINER`):

  | Table | A farmer may read |
  | --- | --- |
  | `project` | the row |
  | `project_member` | their own row only, never the list (it holds neighbours' emails) |
  | `node` | their linked farms, and the gauges; no other farm, not even its name, and no other water user |
  | `crop_area`, `land_cover`, `borehole`, `demand_object` | rows on their linked farms (`borehole`: migration 043; `demand_object`: 088) |
  | `crop` | only the crops planted on their linked farms |
  | `transfer` | rules with either end on a linked farm (the other end is an id they can't resolve) |
  | `farm_link` | their own links |
  | `et_observation` | the observed actual ET of their linked units (277) |
  | `run_publication` | every publication of the project (the notice, counts-only `catchment_view`; 022) |
  | `publication_farm` | the projections of their linked farms (022) |
  | `run_series` | their linked farms' farm-allowlist series (`demand`, `supplied`, `deficit`, `dam_storage`, `spill`, `transfer`) of the **current** publication's run, nothing else (022) |
  | everything else | nothing: no `time_series` (observed and logger flows reveal neighbours' use in a small catchment), no `model_run` (its inputs and summary hold every farm), no other `run_series` (flows such as `inflow_upstream` are a neighbour's outflow when one farm is upstream; catchment series reveal the neighbours' use), no `scenario` (its ops and base name every farm; 024), no invites, teams, jobs, feeds or evidence |

  A farmer writes nothing: every write policy asks for `editor` or `owner`.
- **A link needs a membership and goes with it**: `farm_link` has a foreign
  key to `project_member (project_id, user_id) ON DELETE CASCADE`, so removing
  a farmer, their leaving, or the project going removes their links, and a
  deleted farm node takes its links with it. A save of the model keeps them
  (nodes are upserted by id); a farm changed into a gauge or water user loses
  them (trigger `node_unlink_farmers`), and the Network tab says so first. A trigger allows only `farm`
  nodes and only members whose role is `farmer`; `assert_same_project` keeps
  the node in the project.
- **Farmer invites** (034, WP-2.2): an address without a verified account is
  invited with the role `farmer`, and `invite_node (invite_id, project_id,
  node_id)` holds the farms the invite will link. Accepting it creates the
  membership and those `farm_link` rows together (`app_accept_invites`,
  [§ Email tokens and invites](#email-tokens-and-invites-004_emailsql)).
  Deleting a farm, or turning it into a gauge or water user
  (`node_unlink_farmers` also clears `invite_node`), takes it out of every
  pending invite; the invite stays with its other farms.
- **Who can see a farm** (022, design §10.2): `app_farm_access(project,
  node)` lists everyone who can read that farm, by display name and effective
  role, never an email: its linked farmers, and every viewer-and-above member
  (direct or through the team). It answers a viewer or a user linked to that
  farm, and no row to anyone else, so a farmer on another farm can't ask.
- **Anonymised context** (decision D1, option b): `app_farm_context(project,
  node)` returns the number of farms upstream and downstream of a node and
  the catchment's farm count, never ids or names, to a viewer or a user
  linked to that node, and no row to anyone else.
- **The aggregate rule** (decision D2): `app_other_farm_holders(project)`
  counts the holders of the farms *not* linked to the current user, farms
  linked to the same user counted once and an unlinked farm on its own. A
  farmer-facing aggregate of farm quantities (totals, the even share) is shown
  only when it is at least `k − 1` (`k = 5`, pending the client). One owner
  holding three of five farms therefore can't read the other two's combined
  figures. `app_other_farm_holders(project, node)` (104, issue #51) is the
  count as `node`'s own farmer meets it, the smallest over its linked
  farmers, or for an unlinked farm the holders of every other farm: the farm
  view calls it, so the WUA's "Preview as farmer" hides the even share where
  that farmer's page does. A farmer gets their own count whatever node they
  pass.
- Guards: `src/farms/farms.db.test.ts` (every table, with positive controls),
  `src/projects/role-ladder.db.test.ts` (every `/projects/:id` route but the
  `BELOW_VIEWER` ones answering a farmer `403` at the role check), and a
  catalogue test that every table with a node column has a farmer-aware
  `SELECT` policy or is listed as never read by farmers (none since 022 gave
  `run_series` its publication-scoped farmer policy).

### Applicants (044/045)

A **contributor** (roadmap WP-3.3) is a licence applicant or their
consultant: a direct project member (`POST /projects/:id/members` with
`role: 'contributor'`; the UI calls it "Applicant"), ranked `farmer <
contributor < viewer < analyst < editor < owner`. `044_contributor_role.sql` adds the
enum value alone (it can't be used in the transaction that adds it);
`045_contributor_scope.sql` adds everything else, and
`046_contributor_runs.sql` takes every run row (and other farms' run series)
away from a contributor. `049_applicant_oracles.sql` closes what they could
learn by probing: who is a member (sharing), and whether a hidden
application has a name. `118_applicant_results.sql` adds the results
projection's read and narrows their series further:

- `app_application_run_results(project, scenario, run)`, `SECURITY
  DEFINER`: one application run's recorded scenario, model and summary, its
  base's start and summary (only when a publication of the project names
  the base), `all_proposals` and the k rule (five farm holders, counted as
  `app_share_series` counts them), for whoever reads the application as a
  contributor or above. For the server only: `GET …/scenarios/:sid/results`
  projects it (`scenarios/applicantResults.ts`).
- `app_run_all_proposals(inputs)`, plain SQL: every op the run recorded is
  classed `proposal` (one class per op). `app_contributor_scenario_runs`
  and `app_contributor_run_nodes` (from 045 and 071) now keep only such
  runs, so of an application run with a baseline assumption a contributor
  reads no series at all (`run_series_select_contributor` is unchanged; it
  calls them).

- **Below viewer, like a farmer.** Every existing policy and every
  `requireRole(…, 'viewer')` refuses a contributor untouched (fail closed);
  what they may do is only extra permissive policies. Team roles never map
  to `contributor`, and `app_project_role` takes the max, so a team member
  who is also a contributor is an editor (and their scenarios are team
  scenarios). Hence D1: a consultancy mustn't host the baseline in its own
  team while its staff act for applicants.
- **Farm links.** A contributor keeps farm links (an irrigator applying to
  raise their own dam): `farm_link_check` admits `farmer` or `contributor`,
  and `/farmers` lists and relinks both (`role` on each row). Every farmer
  policy of 020/022 is keyed on `app_farm_nodes()` (the links), not on the
  role, so a linked contributor reads exactly what a farmer with the same
  links reads; the policies that admit "every member" (`app_has_role(…,
  'farmer')`: `project`, `run_publication`, `audit_event` insert) admit a
  contributor, who ranks above a farmer. The audit of WP-2.1's helpers found
  one role test to widen (`farm_link_check`); `app_accept_invites` links
  farms only on a farmer invite, and `app_farm_access` lists a linked
  contributor as the farm's farmer.
- **Tables added alongside WP-3.3** (036–043, audited at the merge,
  `backend/src/scenarios/contributor-tables.db.test.ts`): `signoff`,
  `allocation_source`, `yield_result`, `job` and `api_key` are viewer (or
  owner) policies, so a contributor reads none of them. `note`, `allocation`,
  `allocation_holder` and `borehole` have a farmer policy keyed on
  `app_farm_nodes()`, so a linked contributor reads their own farm's
  farm-visible notes, allocations with the holder's name, and boreholes (and
  the farm node's survey curve, a `node` column), as a farmer does on theirs;
  the notes route lets them write only a farm note on their own farm. 045
  also rewrote `note_select` (037), `signoff_select` (036) and
  `yield_result_select` (040) to exclude `app_hidden_scenario_runs()` (and,
  for a yield on a scenario, `app_scenario_readable`), so a viewer or editor
  doesn't read a note on, a sign-off of or a yield of an application hidden
  from them.
- **`scenario.origin`** `'team' | 'applicant'`, stamped by `scenario_guard`
  from the creator's role and never changed, plus the decision:
  `submitted_at`, `decided_at`, `decided_by → app_user` (covering index),
  `outcome` (since 163_licensing_authority, the responsible authority's
  outcome in the Act's words: `licence_issued`, `licence_refused`,
  `application_rejected`, `not_considered`; only when decided; 163 mapped
  `approved` and `approved_with_conditions` to `licence_issued`, `refused`
  to `licence_refused`) and `decision_note` (≤ 4000), plus the authority's
  record (163): `decision_authority` (1–200, trimmed; NOT NULL exactly when
  there is an outcome, `scenario_decision_recorded`: every decided
  application, never a team scenario an editor only marks decided; "Not recorded (before 163)" on an
  older decision), `decision_date` (the decision letter's date; `decided_at`
  is the app's stamp), `decision_reference` (≤ 200, `''` = none) and
  `reasons_received` (boolean); the last three are empty unless decided
  (`scenario_decision_fields`), and NULL only on a decision before 163. A partial index
  `(project_id, status) WHERE origin = 'applicant'` serves the Applications
  list. `scenario_guard` (from 024's body) also: an application's base is a
  published run of the project (on insert and rebase); only its owner moves
  it (submit, withdraw, back to draft) or edits it; only an editor who isn't
  its owner **and acts for the responsible authority** (163,
  `app_acts_for_authority`: a confirmed delegate since 229; also for an outcome on a team scenario, though
  an editor may still mark a team scenario decided without one) decides it, with an
  outcome, the authority, the date and the reasons flag, and nothing else
  changed; the decision and its record are set once. The one change it lets through is the assessor's
  account going (052): an update whose only change is `decided_by` becoming
  NULL, once the account it named no longer exists (the foreign key's
  `SET NULL`), passes untouched, so the decision stays with no assessor.
  While the account exists, clearing `decided_by` is refused like any other
  change to a decision. `scenario_drop_application_runs` deletes a deleted
  application's runs that nothing keeps (else `SET NULL` would show them to
  every viewer).
- **Granted terms** (227_licence_terms, issue #523 G3): `scenario.granted_ops`
  (the "as licensed" revision of the ops, ≤ 500, the API checks them as the
  scenario's own against the base run, an application's under its
  applicant's mask), `granted_ops_sha256` (RFC 8785, as `ops_sha256`),
  `granted_op_names` (as `op_names`: an application keeps only its own
  nodes' names) and `granted_conditions` (≤ 4000, the licence's conditions in
  words). Set exactly when the outcome is `licence_issued`
  (`scenario_granted_terms`), with the decision, once; issued as applied for,
  the guard writes the applied ops out as the granted ones (`granted_ops_sha256
  = ops_sha256`). A licence issued before 227 was given its applied ops, the
  conditions "Not recorded (before 227): counted as applied for.".
  `scenario_guard` (from 188) refuses terms with any other outcome and keeps
  them with the decision's record.
- **`decision_event (id, project_id, scenario_id, position, kind, forum,
  event_date, reference, note, ops, ops_sha256, op_names, conditions,
  recorded_by, recorded_at)`** (228_decision_events, issue #523 G4): what
  followed a decision, one append-only row per event: `lodged` (an appeal,
  `forum` `water_tribunal` (NWA s148) or `court`), then `upheld`,
  `set_aside` or `varied` (a variation's new granted terms in 227's shape:
  `ops` set exactly then). `decision_event_guard` (SECURITY DEFINER, under
  a per-scenario advisory lock) stamps `position` (from 1), `recorded_by`
  and `recorded_at`; admits only a member acting for the authority
  (`app_acts_for_authority`), never an application's owner, on a scenario
  decided with an outcome; an appeal is lodged only while none is open, an
  outcome only answers the open one in its forum; each event dated on or
  after the one before (the decision letter's date first), not in the
  future. RLS: read by whoever reads the scenario (the policy asks the
  scenario's own policies); inserted by a member acting for the authority;
  no UPDATE or DELETE grant or policy (catalogue `APPEND_ONLY`). Goes with
  its scenario (which a decision keeps) or project; `recorded_by` is SET
  NULL when the account goes. Covering indexes: `(scenario_id, position)`
  unique, `(project_id, recorded_at)`, `(recorded_by)`.
- **`app_scenario_licence(scenario)`** (227, events since 228): the one rule
  for whether a decided scenario's licence counts, as its caller reads it:
  `{ inForce, from: 'decision' | 'event', eventId, appealPending, terms }`,
  NULL until decided with an outcome. The newest `set_aside` or `varied`
  decides (varied: in force on its terms, also after a refusal; set aside:
  not in force); without one, a `licence_issued` decision is in force on its
  granted terms; an open appeal changes only `appealPending`.
  `assessment_member_guard` (from 145) copies the licence's terms in place
  of the ops when it is in force; the evidence report's other applications
  and combined row read the same function (backend `evidence/report.ts`).
- **`scenario_member (scenario_id, project_id, user_id, added_by,
  added_at)`**: the people an applicant shares an application with.
  `(project_id, user_id)` references `project_member` `ON DELETE CASCADE`
  (leaving the project ends the share), with covering indexes. A trigger
  admits only an application of the same project, a member
  `app_share_allowed(project, owner, member)` allows (049), never its owner.
  RLS: read by whoever reads the application; only its owner adds; the owner
  removes anyone and anyone listed may leave; no update.
- **`application_question`** (164_applicant_visibility): "Ask the
  assessors why": an application's party asks about a problem line of its
  check that a rule hidden from them broke. `scenario_id` (164 cascaded:
  it went with the application; since 234_question_kept `ON DELETE SET
  NULL`, nullable: a deleted draft's questions and answers stay with the
  editors, the application's record for the authority's s42 written
  reasons, issue #523 G7; `assert_same_project`), `asked_at`, `scenario_name`
  (the application's name when asked: the assessors can't read a draft's
  row), `problem` (the line as the applicant read it), `op_indexes` and
  `ops` (the ops it names, as they stood), `rules` (the rules' kinds, never
  an id or a name), `assessor_text` (the line in its real words, written by
  the server), `answer` and `answered_at` (set once). No account column:
  who asked and who answered is the audit trail's
  (`application.question_asked` / `_answered`). RLS: editors and up read;
  water_app writes nothing directly. `app_ask_assessors(scenario, …)`
  (SECURITY DEFINER) files one for a party of an applicant's application,
  taking the project and the name from the application;
  `app_answer_assessors_question(project, question, answer)` lets an editor
  answer once (`'answered'`, `'already'`, `'none'`);
  `application_question_guard` refuses a question born answered, a second
  answer or any other change (234: but `scenario_id` going to null with
  nothing else changed, its draft deleted); `app_application_questions(scenario)` gives
  the parties their questions without `assessor_text` or `ops`.
  `app_application_hidden_holders(scenario)` (server only, capped at 5)
  counts the farm holders of an application's hidden farms, its owner left
  out, for the check's masked-rule aggregate.
- **`project_member.party`** (049, text ≤ 80, trimmed, null for none): the
  **applying party** the project owner puts a member in (the applicant, their
  consultant, their client). `app_share_allowed`: a contributor-or-above
  member who isn't the owner and, while the owner is a contributor, is in
  the owner's party (compared ignoring case); an owner who is a viewer or
  above may share with any contributor-or-above member. Since
  413_rls_sweep_closes the rule itself is `share_allowed_rule`, which only the
  schema owner can run (the share triggers and `app_share_candidates` call
  it); `app_share_allowed`, the one `water_app` may call, answers false
  unless the caller holds a role in the project, so it is no oracle on
  another project's members.
  `app_share_candidates(project)` lists, for the current user, whom they may
  share with (id and display name, never an email): the only way an
  applicant names someone, so no answer says who else is a member.
  `project_member_prune_shares` deletes the shares the rule no longer
  allows, of the member's applications or to them: after a change of party
  or role (049), and after a member joins or leaves (393_prune_shares_on_join,
  issue #901). Shares *to* a member who leaves go with their row anyway (the
  foreign key cascades); the leave prune ends the shares *of their own
  applications*, since the rule refuses every share of an owner who is no
  longer a member, so an applicant removed and later re-invited comes back
  sharing with nobody until they share again within the party the owner
  gives them. The join prune catches any share left from before 393 (which
  also deleted every existing share the rule refused).
- **`project_member.specialist`** (167_signers, boolean, default false,
  needs a party: `project_member_specialist_party`): the applying party's
  appointed specialist, who signs the draft evidence packs of the party's
  applications (`app_pack_specialist`; `signoff_insert_specialist`,
  `signoff_select_specialist`). Set by an owner (`member_update`); a party
  change clears it unless the same update sets it. water_app's column
  `UPDATE` grant now includes it.
- **`project_member.acts_for_authority`** (163_licensing_authority) is gone:
  superseded by `authority_delegate` (229), which carried its values over as
  confirmed delegates, and dropped with 163's `project_member_authority`
  trigger and function by 303_contract_licence_words_acts_for (the contract
  step). water_app's column `UPDATE` grant on `project_member` is `role`,
  `party`, `specialist`.
- **Who acts for the responsible authority** (`authority_delegate`,
  229_authority_delegates, issue #523 G5): `(project_id → project CASCADE,
  user_id → app_user CASCADE)` primary key, `proposed_by → app_user SET
  NULL`, `proposed_at`, `confirmed_at` (NULL = proposed), `confirmed_by →
  app_user SET NULL`, `confirmed_via` (`member` | `operator` |
  `grandfathered`, NULL exactly while proposed), `confirmation_note`
  (≤ 200, the operator's reference, `''` otherwise). Indexed on `user_id`,
  `proposed_by`, `confirmed_by`. The authority's own list (the project's
  `settings.responsibleAuthority` names it, backend
  `projects/authoritySettings.ts`): an owner or a member acting for it
  proposes, only a member acting for it confirms (or the operator,
  `authority_confirm_by_operator(project, user, reference)`, invoker's
  rights, closed to water_app: the only way to confirm a project's first),
  the owner withdraws a proposal but can't remove a confirmed delegate, the
  authority removes anyone, anyone steps down (`authority_delegate_guard`;
  RLS: read by viewers and above and the person, insert by an owner or the
  authority, update by the authority, delete by the authority, the person,
  or an owner while proposed; water_app holds `SELECT`, `INSERT`, `DELETE`
  and `UPDATE (confirmed_at)`). The person must hold editor or above,
  directly or through the team, when proposed and confirmed, and lapses
  when they no longer do (`authority_delegate_prune` from `AFTER` triggers
  on `project_member` delete or role change, `team_member` delete or role
  change and `project.team_id`). `app_authority_member(project, user)`: a
  confirmed delegate holding editor or above (internal since 230: invoker's
  rights, closed to PUBLIC and water_app, called only from
  `app_acts_for_authority`, so no account can ask it about a project it
  can't read); `app_acts_for_authority(project)`
  (from 163): that, for the current user; `app_authority_members(project)`:
  the list, for a viewer or above (the members list, the pack's send
  dialog, `holdsRequiredRole`); `app_authority_candidate(s)`: who may be
  proposed (editors and owners, direct or team, not yet listed), for an
  owner or an authority member only. `app_acts_for_authority` gates the
  decision (`scenario_guard`), the baseline endorsement
  (`run_publication_endorse`) and the registration check
  (`app_record_registration_check`). Every change writes an `authority.*`
  event (above). An account going takes its delegations (`user_id`) and
  clears the names on others' (`proposed_by`, `confirmed_by`); a project
  going takes its rows and writes nothing.
- **The conflict guard** (163, D1 (c)): `app_member_role(project, user)`
  (any user's effective role, direct or through the team; not granted to
  water_app) and `app_assert_no_role_conflict(project, user)`, called by
  `AFTER` triggers on `project_member` (insert, role, party), `team_member`
  (insert, role: every project of the team), `project` (moving into a team:
  every member of it), `scenario` (an application's insert) and
  `scenario_member` (insert, update). It raises `check_violation` with the
  constraint name `role_conflict` when an editor or owner is in an applying
  party, owns an application or is shared one; the API answers `409
  role_conflict`. Existing conflicts aren't rewritten.
- **Who reads a scenario** is one function, `app_scenario_visible(project,
  id, origin, status, owner)` (taking columns so the insert's `RETURNING`
  passes it); `app_scenario_readable(id)` looks the row up and calls it. A
  team scenario: viewers. An application: its owner and members (while
  contributors or above), editors once not a draft, viewers once decided.
  Writes: a team scenario, editors; an application, its owner, and an
  editor for the move to `decided`.
- **`model_run`**: `model_run_select` (from 001, rewritten by 045 and
  046) reads a run for a viewer and above only, a scenario run only through
  `app_scenario_readable` too, so an application's draft runs are hidden
  from the editors. **A contributor reads no run row at all**, not even
  their own application's: its `inputs` snapshot is the whole base with the
  ops applied (every farm's parameters) and its `summary` names every farm,
  and RLS can't hide a column (046). A contributor may insert runs of the
  scenarios they read (as themselves; the id is made by the server, since
  `RETURNING` would need the row read). What they get of their runs comes
  through `SECURITY DEFINER` functions: `app_scenario_run_meta(project,
  scenario)` (id, label, engine version, dates, scenario; for whoever reads
  the scenario, never `inputs` or `summary`), used by the scenario list's
  run count and last run and a new run's response; and
  `app_trim_application_runs(project, scenario, keep)`, the owner's
  per-application cap (a `DELETE` needs its rows readable, so 045's
  `model_run_delete_contributor` policy is gone), which spares a kept run
  (`app_run_kept`, the rule `RUN_KEPT_SQL` calls, read past RLS) and deletes nothing for
  anyone but the owner. A published run is **not** readable as a row either.
- **`run_series`**: `run_series_select` (from 001) excludes
  `app_hidden_scenario_runs()` (applications the caller can't read).
  `run_series_select_contributor` (046) reads, of an application run the
  contributor reads, the application's own nodes' series
  (`app_contributor_run_nodes()`: its `owned_node_ids`, the owner's farm
  links, so the consultant reads them too) and no other farm's (their
  demand, supply and storage carry the areas and dams the projection
  blanks); and the share links' catchment keys (`natural_flow`,
  `simulated_outflow`, `observed_flow`, `ewr`, `ewr_shortfall`, `node_id IS
  NULL`) of a published run (current or in the history) or of an
  application run they read, when the catchment has at least 5 farm holders
  (`app_contributor_k_projects()`, counted as `app_share_series` counts
  them). The helpers are uncorrelated set-returning functions, so a query
  evaluates each once (a hashed subplan), not per row. `series_blob` /
  `run_input_series` gain a contributor insert policy for their runs'
  stored inputs; it and `run_series_insert_contributor` check "a scenario
  run I made in this transaction" through `app_own_new_scenario_run`, since
  the contributor can't read the row. `run_input_series` itself stays
  unreadable to a contributor.
- **The published baseline for the server**:
  `app_published_run_input(project, run)` and `app_published_run_series`
  return a published run's snapshot and stored series to a contributor or
  above, for `loadPublishedRunInput`; the API never returns them to a
  contributor. `app_run_brief` gives the base banner its label and date.
- Guards: `src/scenarios/applications.db.test.ts` (every "cannot see" with
  its positive control), `src/projects/role-ladder.db.test.ts` (every
  `/projects/:id` route answering a contributor `403` at the role check
  except the `BELOW_VIEWER` ones), the catalogue tests.

### Publications (022_publication.sql)

The **published baseline** (roadmap WP-2.3; design
[design/farmer-view.md](./design/farmer-view.md) §2, §4): the run an editor
chose for the project's stakeholders, with the WUA's restriction notice.

- `run_publication (id, project_id, run_id → model_run, published_by →
  app_user SET NULL, published_at, note ≤ 2000, restriction_level none |
  advisory | restricted, restriction_pct numeric(5,2) NULL (0–100, NULL with
  none), notice jsonb (081; below), next_expected_on date NULL (E10),
  catchment_view jsonb, superseded_at, updated_at, updated_by → app_user SET
  NULL, auto boolean)`. `auto` (141) is true when an auto run published it
  on its own (`publish/autoPublish.ts`), set on insert and in no UPDATE
  grant; the `farms_short` alert watches only those (§ Alerts). 141
  backfilled it from the `publication.published` audit events' `auto`. A
  partial unique index on `(project_id) WHERE superseded_at IS
  NULL` allows one **current** publication per project; publishing
  supersedes the current one in the same transaction (under a per-project
  advisory lock). Indexed on `(project_id, published_at DESC)`, `run_id`,
  `published_by`, `updated_by`, `endorsed_by`.
- **The responsible authority's endorsement** (163_licensing_authority):
  `endorsed_by → app_user SET NULL`, `endorsed_at`, `endorsement_note`
  (≤ 2000), granted to water_app's `UPDATE`. `run_publication_endorse`
  stamps `endorsed_at` and `endorsed_by` itself and refuses anyone but
  `app_acts_for_authority`; `run_publication_final` (from 067's) lets an
  endorsement onto a superseded publication too (an application may rest on
  it) and refuses any change to one once made, except the endorser's
  account going clearing `endorsed_by`. The `run_publication_endorsement`
  CHECK keeps `endorsed_by` and the note empty without `endorsed_at`.
- **The revision (389_publication_revision, issue #885):** `revision
  integer NOT NULL ≥ 1`, what a Publish dialog's or Edit notice form's
  `basedOn` names (api.md § Publication). The `run_publication_count_revision`
  trigger keeps it: 1 on insert whatever the row says, one more on every
  UPDATE of `note`, `restriction_level`, `restriction_pct`, `notice` or
  `next_expected_on`. It's in no water_app grant (022's, 081's and 163's
  column grants are unchanged), so only that trigger moves it; superseding,
  endorsing and an account going leave it alone. The trigger fires before
  `run_publication_final` (name order), so a superseded publication's notice
  columns written again, even unchanged, are refused as history.
- **The notice, by language (081_notice_languages.sql, issue #58).**
  `notice` is one jsonb object from a language code to the WUA's words in
  that language, `{"en": "…", "af": "…"}`; `{}` is no notice (never NULL).
  The `run_publication_notice_valid` CHECK (`app_notice_valid`) holds the
  shape: an object whose keys look like language codes (`^[a-z]{2,3}$`) and
  whose values are strings, non-blank and at most 2000 characters. Which
  codes are languages the app supports is the API's check, against the one
  language table (`packages/engine/src/languages.ts`): a CHECK can't read a
  table, and a notice in a language later dropped from the list stays
  readable history. A reader gets the notice in their language, else
  English, else the first other language of the table that has one
  (`pickNotice`, `packages/engine/src/views/notice.ts`). 081 replaced 022's
  `notice_en` / `notice_af` columns in one expand/contract (the app wasn't
  deployed): it added `notice`, copied the written ones into it (a blank one
  is no notice in that language; `run_publication_final` is off for the
  copy, since it touches superseded rows), re-created `app_share_view` and
  dropped the two columns.
- `publication_farm (publication_id → run_publication CASCADE, project_id,
  node_id → node CASCADE, view jsonb, PRIMARY KEY (publication_id, node_id))`,
  indexed on `node_id` and `project_id`: one farm's `FarmProjection`
  (`packages/engine/src/views/farmView.ts`), computed once by
  `farmProjection` when the run is published, for every farm of the run's
  model snapshot that is still a farm of the project. **Append-only**: what
  the farm's farmers were shown (no `UPDATE` or `DELETE` grant; rows go with
  their publication or node). `view.dataFrom` (the run's first day, issue
  #74) is on projections stored since; the farm routes fill it from
  `catchment_view.runStart` for an older row when they read it
  (`farms/view.ts` `currentFor`), rather than rewrite append-only rows.
- `catchment_view` is the engine's `CatchmentView` plus the run's engine
  version, runoff model and calibration headline: counts and dates only (days
  the reserve was not met at each EWR site over the run, the season and 30
  days; the farm count). No flow volume and no total of farm quantities,
  because every member, farmers included, reads it (design §10.3).
  Since WP-2.14 it also holds `recent`: the number of farms short at least
  one day in the 7 and 30 days to `dataUntil` (`publish/recent.ts`), for the
  team portfolio. The API strips `recent` from a farmer's publication
  response (with few farms a count identifies a neighbour); the share
  function copies an allowlist that doesn't include it.
- **The season.** Every projection figure is over 1 October (the water
  year's start) to the run's last day (`dataUntil`), and the curtailment
  row is `computeCurtailment` over that season, not the modeller's report
  window (E5). The binding EWR site is read from the run's
  `ewr_binding_site` series (engine ≥ 1.5.0, stored for every farm upstream
  of two or more EWR sites; other farms' follows from the charge). A run
  saved before 1.5.0 has none, and there it is recomputed with the engine's
  attribution on the run's stored flows (exact unless the transfer rules form
  a loop in a run without the per-rule `transfer_rule@<rule id>` series,
  i.e. one saved before engine 1.6.0; see the file header).
- **Immutable but for the notice.** `water_app` has `UPDATE` on the notice
  columns (`restriction_level`, `restriction_pct`, `notice`),
  `note`, `next_expected_on`, `superseded_at`, `updated_at` and `updated_by`
  only; the run, the projection, the publisher and the date can't change
  (the catalogue test pins the list).
- **Keeps its run.** `run_id` has no cascade (`NO ACTION`, checked at the end
  of the statement, so deleting a whole project still works; `RESTRICT` would
  fail it), a publication cites its run (`model_run_cited`, so `trimRuns`
  skips a run any publication holds) and `DELETE
  …/runs/:runId` answers `409`.
- **History: the newest 12 per project.** The `run_publication_cap` AFTER
  INSERT trigger (`SECURITY DEFINER`, since the editor who publishes may not
  delete publications) deletes the older superseded ones with their farm
  rows; their runs become trimmable again. `PUBLICATION_HISTORY_MAX` in
  `backend/src/publish/publish.ts` holds the same number.
- **A run of the model only.** The `run_publication_model_run` BEFORE INSERT
  trigger (188) refuses a scenario run, live or of a deleted scenario
  (`from_scenario`, `check_violation`); `POST …/publication` answers `409`
  first.
- **RLS.** `run_publication`: SELECT any member, farmers included
  (`app_has_role(project_id, 'farmer')`); INSERT editor, as yourself
  (`published_by` = the current user); UPDATE editor; DELETE owner.
  `publication_farm`: SELECT viewer, or a farmer whose `app_farm_nodes`
  holds the node; INSERT editor. `run_series` gains
  `run_series_select_farmer` (above). `assert_same_project` (re-created from
  001 with `%run_id` → `model_run` and `%publication_id` →
  `run_publication` branches) keeps a publication's run, and a projection's
  node and publication, in the project.
- The modeller's `note` is for the project's staff: the API returns it to
  viewers and above only. RLS can't hide one column, so it is readable by a
  farmer at the database level; the publish dialog says farmers don't see it
  through the app ([security.md](./security.md)).
- Share links read the current publication through their own definer
  functions ([§ Share links](#share-links-025_share_linkssql)). Not built
  yet: the audit log of notice changes (WP-2.4).

### Share links (025_share_links.sql)

Read-only links to the current publication for people outside the project
(WP-2.3 phase 2; [api.md § Share](./api.md#share),
[security.md § Share links](./security.md#share-links)).

- `share_link (id, project_id → project CASCADE, label ≤ 100, token_hash
  bytea UNIQUE (SHA-256, CHECK 32 bytes), created_by → app_user SET NULL,
  created_at, expires_at NOT NULL (1–365 days after created_at, CHECK),
  revoked_at, revoked_by → app_user SET NULL, last_used_at)`. Indexed on
  `(project_id, created_at DESC)`, `created_by` and `revoked_by`. The
  `share_link_issue` trigger stamps `created_by` / `created_at` and clears
  the revocation and use stamps on insert.
- **RLS.** SELECT, INSERT (as yourself) and UPDATE: owner. `water_app` has
  `UPDATE` on `revoked_at` / `revoked_by` only and no `DELETE` (the
  catalogue test's column-only and keep-forever lists): a link is revoked,
  never removed, and goes with its project. The `share_link_revoke_final`
  trigger (065) makes a revocation permanent: once `revoked_at` is set,
  neither it nor `revoked_by` changes, except `revoked_by` going `NULL` when
  that account is deleted (067: only then, never for a live account).
- `app_share_view(p_hash)` (`SECURITY DEFINER`, `VOLATILE`): for a live link
  of a project with a current publication, one row of `project_name,
  published_at, published_by (display name), catchment_view (allowlisted
  keys, the outlet unnamed), restriction_level, restriction_pct, notice
  (jsonb, by language), next_expected_on`; no row otherwise (081 re-created
  it for the `notice` column). Sets `last_used_at` when
  it answers and the last bump is over an hour old.
- `app_share_series(p_hash, p_key)` (`SECURITY DEFINER`, `STABLE`): one row
  of `label, unit, monthly_start, monthly[] (monthly means, NaN as none),
  recent_start, recent[] (the last 365 days)` for a catchment key of the
  current published run, only with at least 5 farm holders (`FARMER_K`).
- **Targets (115_scenario_share_notes, WP-3.15; 128_pack_share_notes).** `target_kind` (`NULL`,
  `'scenario'` or `'pack'`) and `target_id` (uuid),
  both or neither (`share_link_target_both`). `NULL` is the baseline link
  above, unchanged. A scenario link's `target_id` is a scenario of the same
  project (the `share_link_target_check` trigger, on insert only: the target
  is fixed, water_app has no UPDATE on it, and a revoke must still work once
  the scenario is deleted, which leaves a dead link); a pack link's is an
  evidence pack of the same project (the same trigger, 128). Indexed on
  `(target_id, created_at DESC)` where set.
  - **RLS** (`app_share_link_visible` / `app_share_link_creatable`,
    `SECURITY DEFINER`): the owner reads, makes and revokes every link, as
    before. A scenario link is also made by an editor on a scenario they read
    (`app_scenario_readable`) or by its applicant (`owner_user_id`, a
    contributor or above), only for an application (`origin = 'applicant'`:
    a team scenario's ops name the real farms with their values) while it is
    `submitted` or `decided`; it is
    listed and revoked by the editors who read the scenario and by whoever
    made it. A pack link (128) is made by an editor or the owner, only while
    the pack is `issued`, and listed and revoked by the project's editors
    (they read every pack) and the owner; since 131 also by the
    application's owner for their own application's issued pack
    (`app_applicant_pack_meta`'s `canShare`), listed and revoked by the
    contributor who made it.
  - `app_share_view` and `app_share_series` answer an untargeted link only.
  - `app_share_scenario(p_hash)` (`SECURITY DEFINER`, `VOLATILE`): for a live
    scenario link whose application is `submitted` or `decided`, one row of
    `project_name, scenario (allowlisted jsonb: ids, name, description,
    origin, status, decision, ops and hash, owned node ids, the op names of
    the owned nodes only; since 291 the granted terms with a licence issued
    (`app_share_terms`: ops, hash, the owned nodes' names among
    granted_op_names, conditions, as applied), the `decision_event` rows
    (position, kind, forum, date, reference, note, a variation's terms;
    never `recorded_by` or `recorded_at`, the newest 100) and
    `app_scenario_licence`'s standing with its event by position; since
    300_share_wula the WULA reference, `wula: { number, works: [{ ref, text
    }] }` or NULL when neither was given, from 294's `scenario.wula_number`
    and `wula_works`),
    base_run, base_stamp, base_digest, runs, comments`. Since 291 every
    list of ops in it (the scenario's, the granted terms', a variation's)
    and each run's classes leave out an `allocation.set` on a unit that
    isn't the application's own (`app_share_kept`), with `withheldOps`
    counting them; each hash stays the full list's. `app_share_terms` and
    `app_share_kept` are callable only by the schema owner. `runs` are the newest 5 runs whose snapshot records the
    scenario's current ops hash and base, each with its projection
    (app_share_run_projection: dates, engine version, EWR days not met, each
    EWR site's compliance with the outlet unnamed; volumes only at 5 or more
    farm holders and only when every op of the run was a proposal), its
    classes per op, stamp and digest: the API shows the newest whose stamp
    verifies. `comments` are the undeleted `public_participation` notes on
    it, the newest 500, with their authors' display names. Bumps
    `last_used_at` at most once an hour.
  - `app_share_pack(p_hash)` (128, `SECURITY DEFINER`, `VOLATILE`): for a
    live pack link whose pack was issued (issued, superseded or withdrawn;
    never a draft), one row of `pack (id, project id, title, mode,
    version), verify (app_verify_pack's object for it, unchanged), figures,
    comments`. `figures` only while the pack is `issued`:
    `app_share_pack_projection(manifest.report, volumes)`, an allowlist of
    the frozen report (identity dates and versions, page 1's river rows,
    each EWR site's compliance with the outlet unnamed, the paired change by
    month; the volume rows only at 5 or more farm holders and no changed
    baseline assumption). `app_share_pack_projection` and
    `app_share_pack_band` are callable only by the schema owner. Bumps
    `last_used_at` at most once an hour.
  - `app_run_digest` (077) is split: `app_run_digest_body(p_run)` is the
    digest, unchanged, callable only by the schema owner (and so by definer
    functions); `app_run_digest` keeps its read check and calls it.

### Notes (037_notes.sql)

Plain-text notes and comments kept against what they are about (WP-2.7;
[api.md § Notes](./api.md#notes), [ui.md § Notes](./ui.md#notes)).

- `note (id, project_id → project CASCADE, author_id → app_user SET NULL,
  created_at, edited_at, deleted_at, deleted_by → app_user SET NULL, body
  text 1..4000, node_id → node CASCADE, run_id → model_run CASCADE,
  setting_key text, scenario_id → scenario CASCADE (115), pack_id →
  evidence_pack CASCADE (128), visibility 'team' | 'farm' | 'assessors' |
  'parties' | 'public_participation')`.
  - **The target** is a nullable typed foreign key, not a polymorphic id, so
    the foreign keys and the same-project trigger (`assert_same_project
    ('node_id', 'run_id', 'scenario_id', 'pack_id')`; 115 taught it
    `%scenario_id`, 112 `%pack_id`) work. `note_one_target` allows at most
    one of `node_id`, `run_id`, `setting_key`, `scenario_id`, `pack_id`;
    none is a project-level note.
    `setting_key` is a settings group (`flow`, `ewr`, …) or path
    (`flow.a`), `^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$`, ≤ 100.
  - **A note goes with its target**: a deleted node or run, or a trimmed
    run, takes its notes (cascade). Saving the model upserts nodes by id, so
    a save keeps them.
  - **`visibility`**: `team` (viewers and above) or `farm` (also the farmers
    linked to the note's node). `note_farm_on_node` requires a node for
    `farm`; the API also requires the node to be a farm. A scenario note
    (115, WP-3.15) may also be `assessors`, `parties` or
    `public_participation` (`note_participation_on_scenario` requires a
    scenario for the first two, and a scenario or a pack for the third). Who reads (`note_select` for `team`,
    `note_select_scenario` through `app_scenario_note_visible`) and writes
    (`note_insert` through `app_scenario_note_writable`) each, on a scenario:

    | visibility | reads | writes |
    | --- | --- | --- |
    | `team` | viewers and above who read the scenario (`app_scenario_readable`) | the same |
    | `assessors` | editors and above who read it; the author | editors who read it; its parties |
    | `parties` | editors who read it; its parties (the owner and `scenario_member`s, contributor or above, `app_scenario_party`) | the same |
    | `public_participation` | editors who read it; its parties; any member contributor or above while it is **open for comment** | any member contributor or above, the assessors included, while it is open for comment |

    Open for comment (`app_scenario_commentable`, members only): a live
    scenario share link, or decided after it was ever shared. A scenario that drew public
    comments can't be deleted (the `scenario_comments_kept` trigger, a
    `restrict_violation`; the route answers `409` first through
    `app_scenario_has_public_comments`), so the participation record doesn't
    cascade away with a withdrawn application; deleting the project still
    takes it. A farmer reads and writes none of them. A
    note's author always reads it, and a deleted one stays readable to its
    author and to editors, as for every note. In practice: an NGO comments
    through the link with no role (a link participant, below); the
    applicant and their consultant talk to the assessors in `parties` or
    `assessors`.
  - **A pack note** (128, WP-3.15) is `team` or `public_participation`
    only (`note_pack_audience`):

    | visibility | reads | writes |
    | --- | --- | --- |
    | `team` | viewers and above who read the pack (`note_select`, through evidence_pack's own policy) | the same (`note_insert`) |
    | `public_participation` | editors and above; its author; any member contributor or above while the pack is **open for comment**, or once it was ever shared and is superseded or withdrawn (`note_select_pack`, `app_pack_note_visible`) | any member contributor or above while it is open for comment (`app_pack_note_writable`) |

    Open for comment (`app_pack_commentable`, members only): the pack is
    `issued` and has a live pack link. A pack past draft is never deleted
    (112), so its comments stay; a draft's team notes go with it (cascade).
    Every edit of a scenario or pack note is kept (`note_write_revision`).
  - **Link participants (166_public_participation).** `note.share_link_id`
    (→ `share_link`, `SET NULL`, covering index; `public_participation`
    only): the link a comment was posted through, written only by
    `app_share_comment` (`SECURITY DEFINER`; `note_insert` refuses a
    `share_link_id` from water_app). Any signed-in account comments through a
    live link to a submitted or decided application, or an issued pack, with
    no `project_member` row, 10 an hour per account; they read nothing of the
    project. `note.register_consent` (boolean, `public_participation` only,
    fixed at insert): the commenter agreed to give their name and email to
    the applicant for the GN R267 reg 18 register.
    `app_participation_export(project, scenario)` builds the reg 19 record
    for the application's owner and its editors (emails only where
    consented); `app_share_objection(token hash)` the notice's details for a
    share page; `app_subject_participation()` a person's own public comments
    for their export; `app_link_comment_author(note)` a link comment's author
    name for the project's members.
  - Indexed on `(project_id, created_at DESC)` and each foreign key.
- **Soft delete, then erasure after 90 days.** `deleted_at` / `deleted_by`:
  the note is hidden at once, and its row, body and earlier texts stay for
  90 days so a mistake or a complaint can be looked into. Then the job tick
  erases them (`app_purge_deleted_notes`, 158_note_purge.sql, called with
  `DELETED_NOTE_RETENTION_DAYS` in `jobs/runner.ts`; `note_revision` goes by
  its cascade). The `note.deleted` audit event, which never held the body,
  stays. A note on a scenario past draft (submitted, withdrawn, decided) or
  a pack past draft is part of that licence record and is kept, hidden, with
  it (POPIA s14(6)(b); provisional position, pre-counsel research,
  2026-10-01). `water_app` has no `DELETE` (the catalogue test's
  keep-forever list: the definer function is the only path) and may
  `UPDATE` only `body`, `edited_at`, `deleted_at` and `deleted_by` (its
  column-only list). The `note_guard` trigger lets only the author change
  the body, stamps `edited_at` and `deleted_by` itself, and refuses to touch
  a deleted note.
- **RLS.**
  - SELECT: viewers and above see every note that isn't deleted; editors, and
    a note's author, also see deleted ones (Postgres checks an updated row
    against the SELECT policies, so an author who isn't an editor couldn't
    otherwise delete their own note). A farmer sees `farm` notes on their
    linked nodes (`app_farm_nodes`), never a `team` note, a run, settings or
    project note, or another farm's.
  - INSERT, as yourself (`author_id = app_current_user_id()`), never already
    edited or deleted: a viewer and above anywhere; a farmer only on a linked
    node and only with `visibility = 'farm'`.
  - UPDATE: a visible, undeleted note, by its author or an editor. Editors
    moderate: they soft-delete, they can't rewrite (`note_guard`).
  - No DELETE policy.
- The API lists no deleted note to anyone. Deleting records `note.deleted`
  in the audit log; adding and editing don't (the row carries its author,
  `created_at` and `edited_at`).
- **`note_revision`** (115, WP-3.15): `(id, note_id → note CASCADE,
  project_id → project CASCADE, body, written_at, edited_at, edited_by →
  app_user SET NULL)`, the text a scenario note had before each edit (when
  it was written, when an edit replaced it, by whom: the author, the only
  one who edits). Written by the `note_write_revision` trigger (`AFTER
  UPDATE OF body`, `SECURITY DEFINER`) on every body change of a note with a
  `scenario_id` or (since 128) a `pack_id`; other notes keep none. RLS: SELECT where the note itself is
  readable (the policy's subquery runs under the caller's note policies);
  water_app has SELECT only (the catalogue test's append-only and
  written-through-a-function lists). Indexed on `(note_id, edited_at)`,
  `project_id` and `edited_by`. In the person's data export under each of
  their notes (`revisions`), and not in the project export (which leaves
  scenario notes out, as it leaves scenarios out).
- **In the project export** (`GET /projects/:id/export.json`,
  `loadDocumentNotes` in `projects/document.ts`): yes. What the team wrote
  down is the project's data as much as its series, so the document carries
  a `notes` array (body, author's display name, times, target with the
  node's id and name or the run's id and label, `visibility`). It reads
  through RLS as the exporter, who is a viewer or above (a farmer can't
  export, so a `team` note never leaves through a farmer), and never
  includes a deleted note, even for the editors and authors RLS shows the
  body to: the export matches what the app lists. **The importer ignores
  them** (`ProjectFile` has no `notes`; the import dialog says so and
  doesn't send them): a note is its author's words, the insert policy only
  lets you write as yourself, and re-authoring them as the importer would
  misattribute them. The export isn't a POPIA data-subject export (that is
  still open, security.md § Known gaps); when it lands, a user's own notes
  (as author) belong in it.
- **In a copy** (`POST /projects/:id/copy`): no. A copy is a fork that
  diverges, and the notes are about the original's farms, runs and
  settings, which the copy's fresh ids and absent runs no longer are.
  Keeping each note's author would mean inserting as someone else, which
  RLS forbids (`note_insert`) and rule 1 won't bypass; copying them under
  the copier's name would misattribute them; and a personal copy of a team
  project would carry the team's discussion out of the team. The original
  keeps its notes. Tested in `notes/notes.db.test.ts` (export, import,
  copy).

### API keys (039_api_keys.sql)

Per-project keys for the ingest endpoint: a logger gateway or a script
merges daily readings without a session (WP-2.9;
[api.md § Ingest](./api.md#ingest), [security.md § API keys](./security.md#api-keys)).

- `api_key (id, project_id → project CASCADE, name 1–100, prefix (generated:
  the first 8 characters of id, UNIQUE), key_hash bytea UNIQUE (SHA-256 of
  the whole key, CHECK 32 bytes), scopes text[] (CHECK ⊆ {series:write},
  non-empty; default {series:write}), allowed_series jsonb NULL (NULL: any
  series; else an array of 1–50 { kind, name }), created_by → app_user SET
  NULL, created_at, last_used_at, expires_at NULL (≤ 3650 days after
  created_at, CHECK), revoked_at, revoked_by → app_user SET NULL)`. Indexed on
  `(project_id, created_at DESC)`, `created_by` and `revoked_by`. The
  `api_key_issue` trigger stamps `created_by` / `created_at` and clears the
  revocation and use stamps on insert.
- The key is `wm_<prefix>_<43-char base64url secret>`: the prefix finds the
  row, the secret is 32 random bytes. Only the hash is stored.
- **RLS.** SELECT, INSERT (as yourself) and UPDATE: owner. `water_app` has
  `UPDATE` on `revoked_at` / `revoked_by` only and no `DELETE` (the
  catalogue test's column-only and keep-forever lists): a key is revoked,
  never removed, so the audit events that name it keep their link. The
  `api_key_revoke_final` trigger (067) makes a revocation permanent, as
  065 does for share links: once `revoked_at` is set, neither it nor
  `revoked_by` changes, except `revoked_by` going `NULL` when that account
  is deleted.
- `api_key_throttle (key_id PK → api_key CASCADE, tokens, refilled_at)`: a
  token bucket per key, the `login_throttle` pattern (deny-all policy,
  reached only through `app_api_key_take`).
- **Key context.** `withApiKey` (`db/tx.ts`) sets `app.current_api_key_id`
  (transaction-local) and no user. `app_current_api_key_id()` reads it;
  `app_api_key_project(p_scope)` (`SECURITY DEFINER`) is the key's project
  while the key is live (not revoked, not expired) and holds the scope (NULL:
  any), and NULL in a transaction that also has a user;
  `app_api_key_allows(kind, name)` checks `allowed_series`;
  `app_api_key_label()` is the audit actor label.
- **Which names a key's list holds** (240_series_name_key_listed.sql):
  `app_series_name_key_listed(project, kind, name)` (`SECURITY DEFINER`,
  `EXECUTE` to `water_app`) is true when a live key of the project (not
  revoked, not expired) has an `allowed_series` naming exactly that
  `{ kind, name }`; a key with no list names nothing in advance. It is false
  unless the caller is an editor of the project (`requireRole`'s rule), and
  returns only the boolean. The series rename (`PATCH …/series/:id { name }`,
  issue #556) uses it to refuse renaming a listed series or to a listed name,
  since `api_key` is owner-only and an editor may rename: the key would
  otherwise push into a new series under the old name, or into this one
  under the new.
- **Automatic re-runs** (042_auto_rerun.sql, [§ Jobs](#jobs-016_jobssql)):
  a key's ingest that changes days queues the project's re-run (when it has
  automatic runs on) with the key's **creator** as the acting user; the job
  runs as that person and fails closed if they are no longer an editor. When
  the creator's account was deleted (`created_by` SET NULL) there is nobody
  to run as, so the re-run is **skipped** (no job, `rerunQueuedFor: null`)
  and the ingest still commits: data from a logger is never lost for want of
  a run. Any owner can fix it by replacing the key.
- **Key policies** (permissive, beside the role policies):
  `time_series_api_key_select/insert/update` (`project_id =
  app_api_key_project('series:write') AND app_api_key_allows(kind, name)`;
  no delete), and `audit_event_api_key_insert` (`actor_user_id IS NULL`,
  `actor_api_key_id` the transaction's key, the key's project). Every other
  table's policies need a user, so a key sees nothing else.
- `series_key_days (project_id, series_id, api_key_id, days datemultirange
  NOT NULL, non-empty)` (053_series_key_days.sql): the days of a series each
  key wrote and nobody has written since, which the ingest hold leaves out
  of the outlier limit it judges that key's pushes by
  ([security.md § API keys](./security.md#api-keys)). PK `(project_id,
  series_id, api_key_id)`; composite foreign keys to `time_series
  (project_id, id)` and `api_key (project_id, id)` (both `CASCADE`, each with
  a new `UNIQUE (project_id, id)`), the key's covered by `(project_id,
  api_key_id)`. A side table, not a column like `feed_days`: one feed per
  series, but any number of keys. `series/merge.ts` `mergeSeries` keeps it in
  the same transaction as the series row: a key's merge adds the days whose
  value it changed; anyone else's merge releases the days it writes (even
  with the same value) from every key, and `replaceSeries` (a replace, a
  restore, a feed's confirmed replacement) releases them all. RLS: a key
  reads, inserts and grows its own rows on series it may write (the
  `time_series` key conditions); an editor reads, shrinks and deletes the
  project's rows. `series_key_days_guard` holds each to its direction (a key
  only adds days, a person only releases them, no row moves), so neither can
  move a day into or out of a key's record the other way. `water_app` may
  update `days` only (the catalogue test's column-only list). For a series
  the key alone fills, the hold's reference is the latest manual run's
  input of it (`run_input_series.series_id`, 056, § Stored run inputs).
- `app_api_key_lookup(p_prefix)` (`SECURITY DEFINER`): the row for a prefix
  (id, project id and name, hash, name, scopes, allowed series, live) for
  the backend's constant-time hash comparison.
- `app_api_key_take(p_key, p_capacity, p_per_minute)` (`SECURITY DEFINER`):
  takes one request from the key's bucket under a row lock (0: go ahead, and
  `last_used_at` is bumped at most once a minute; > 0: seconds to wait; -1:
  the key is dead).

### Teams (002_teams.sql, 008_team_viewer.sql, 055_team_settings.sql)

Users and groups work across many catchments. A **team** (e.g. a consultancy
or a catchment management agency) has members with a team role, and projects
may belong to a team (`project.team_id`):

| Team role | Effective role on every team project |
| --- | --- |
| `viewer` | `viewer` (read-only: e.g. a WUA clerk or a client reviewer) |
| `analyst` | `analyst` (reads, and makes and runs team scenarios; 434/435, § Analysts) |
| `member` | `editor` |
| `admin` | `owner` (and manages the team: rename, members, delete) |

The mapping is one to one, so the UI shows a team role by the project role it
gives: Viewer, Analyst, Editor, Owner, one set of names for teams and projects
(`frontend/src/lib/api/roleLabels.ts`, issue #162). The enum values above are
what the database and API store and send; only the display names are shared.

Direct project membership still works on top — the **effective role is the
higher of the two** (`app_project_role()`). Every project policy goes through
`app_has_role()`, which uses the effective role, so team access applies to all
project-scoped tables at once. The team's creator becomes its first admin and a
team always keeps at least one admin (same trigger pattern as project owners,
including the per-team advisory lock, 149).
Deleting a team keeps its projects with their direct members (`ON DELETE SET
NULL`). No project is orphaned, because the keep-owner trigger counts direct
`project_member` rows only: the creator starts as a direct owner, and a project
always keeps at least one. A project can only be created in, moved into or
copied into a team where the user is a `member` or `admin` (moving needs owner,
checked by the backend, and keeps the mover as a direct owner): a team `viewer`
would otherwise become the direct owner of a project inside a team they can
only read. `project_insert` and `project_update` enforce this (008);
`project_update` only gates a *change* of team, so a direct editor can still
edit a project whose team they only view. A viewer copying a team project gets
a personal copy. **Taking a project out of a team, or into a different one,
also needs admin on the team it leaves** (issue #900,
392_team_project_move_admin): a plain member who created it, or an outside
person the team made a direct owner, owns it directly but may not take it from
the team's admins (nor keep it by moving it out and then leaving). RLS's WITH
CHECK can't see the old team, so the BEFORE UPDATE OF `team_id` trigger
`project_team_move_guard` refuses it for water_app (not for the owner role, so
`ON DELETE SET NULL` still works), and `PATCH /projects/:id` answers
`403 team_move_admin` first.

**Leaving a team takes its projects with it** (operator decision,
2026-11-24; `backend/src/teams/leaveProjects.ts`). When someone leaves a
team or a team admin removes them, their direct `project_member` rows on the
team's projects go in the same transaction, the projects they created
included (a `farmer` row stays: it reaches only their own farm). Where they
were a project's only direct owner, the keep-owner trigger would refuse
that, so direct ownership is handed to a team admin first: the admin
removing them, or, when they leave themselves, the team's longest-standing
other admin (`team_member.added_at`). That admin gets a direct `owner` row,
or has theirs raised to owner. A team always keeps an admin besides the one
leaving (`team_member_keep_admin`), so there is always someone to hand to.
Each removal from a team takes a per-team advisory lock first
(`team_leave:<team>`, `lockTeamLeave`), so two removals at once run one
after the other and the second reads what the first committed: a member
leaving while the admin who would receive their project also leaves still
ends with the remaining admin as its direct owner. History: `member.added`
or `member.role` with `handedFrom`, then `member.removed` with `leftTeam`
and the team's name, on each project. Tests: `teams/leave-projects.db.test.ts`.

**Privacy contact** (168_team_privacy_contact, POPIA s18(1)(b)): the team,
as the client organisation, is the responsible party for its projects'
information, so it names whom people ask: `privacy_contact_name` and
`privacy_contact_email` (both or neither; CHECK
`team_privacy_contact_complete`) and an optional `privacy_contact_postal`.
`team_select` lets members read them and `team_update` lets only an admin
change them. A farmer has no team role, so `app_project_privacy_contact(p_project)`
(SECURITY DEFINER, pinned search path) returns the team's name and the three
fields, and nothing else, to anyone with a role on the project; no row for a
non-member, a project without a team, or a team without a contact.

`app_project_role()` maps each team role explicitly and gives an unknown one no
access (NULL), so a role added later can never fall through to `editor`
(435 redefines it with `analyst → analyst`). The enum is ordered `viewer <
analyst < member < admin`. `008` adds `viewer` with `ALTER TYPE
… ADD VALUE` inside the migration runner's per-file transaction, which
PostgreSQL allows as long as nothing in that transaction *uses* the new value:
the mapping compares the role as text for that reason. `434` adds `analyst`
(`BEFORE 'member'`) in a file of its own and `435` uses it (§ Analysts).

**`team.settings`** (055, roadmap WP-2.14, decision D11): a jsonb document,
`'{}'` by default. Its one key so far is the portfolio's traffic-light
thresholds, `{ "portfolio": { "thresholds": { "green": 5, "amber": 20 } } }`:
percent of the last 30 days with the outlet EWR not met, green below `green`,
amber below `amber`, red otherwise, each 0–100 with `green < amber`. Absent
means the defaults (5 % and 20 %, `portfolio/status.ts` `EWR_THRESHOLDS`),
which the hydrologist still has to confirm. They judge only the EWR status
(the teams list and the team page): the project list's status is irrigation
supply since issue #558, judged by fixed, provisional cut-offs
(`IRRIGATION_THRESHOLDS`, 95 % and 80 % of demand supplied) that are not a
team setting. The `team_settings_valid` CHECK
(`app_team_settings_valid`, plpgsql so each step is guarded before the next
casts) holds that shape for any writer and rejects unknown keys; the API
validates the same (`teams/settings.ts`). Access needs no new policy:
`team_select` lets every member read it (the portfolio says which thresholds
apply), `team_update` lets only an admin change it, and water_app's
table-level grant on `team` covers the column. A change is recorded as a
`team_thresholds.changed` audit event on **each** of the team's projects
(`recordTeamAudit`), since it changes the status each one shows on the
portfolio; `audit_event` rows belong to a project, so a team with no projects
records nothing (nothing it holds changed).

### Two database roles

| DB role | Used by | Privileges |
| --- | --- | --- |
| `water` | The migration runner (and `pnpm dev:db:psql`) | Owns the schema; runs DDL |
| `water_app` | The backend at runtime (the API and the job worker) | `SELECT/INSERT/UPDATE/DELETE` on the app tables only (`model_run`: `UPDATE` on `notes` alone, 007; `job`: `SELECT/INSERT` only, 016; `yield_result`: `SELECT/INSERT/DELETE`, 040; `scenario_sweep` and `scenario_sweep_member`: `SELECT/INSERT/DELETE` and `UPDATE` of the outcome columns only, 062; `seasonal_outlook`: the same, 063; `seasonal_outlook_member`: `SELECT/INSERT/DELETE`, no `UPDATE`, 063; `assessment` and `assessment_member`: `SELECT/INSERT/DELETE` and `UPDATE` of the outcome columns only, 145). **No `BYPASSRLS`, no superuser, owns nothing**, so every policy applies to it. |

Locally both roles have throwaway passwords (`dev/postgres/00-roles.sql`,
`backend/.env.development`). In production, `water_app`'s password is a real
secret kept in `infra-secrets` (see [security.md](./security.md)).

### Row-level security

- Each API request that touches project data runs in **one transaction**. At the
  start the backend sets `set_config('app.current_user_id', <uuid>, true)`
  (transaction-local, so a pooled connection can't leak it to the next request).
- `app_current_user_id()` reads that setting. `app_has_role(project, minRole)`
  is `SECURITY DEFINER` and compares the effective role from
  `app_project_role()` (direct `project_member` row or team membership).
- Every `SECURITY DEFINER` function in `public` is executable by `water_app`
  only (trigger functions by nobody but the owner): `PUBLIC` is revoked, and
  the owner's default privileges (028_definer_grants) grant a new function to
  `water_app`, never `PUBLIC`. A migration that adds one should still write its
  own `REVOKE ALL … FROM PUBLIC` / `GRANT EXECUTE … TO water_app`; the
  catalogue guard fails if one is left open to `PUBLIC`.
- Policies on `project`, `project_member` and every model-data table (`node`,
  `crop`, `crop_area`, `transfer`, `time_series`, `model_run`, `run_series`):
  SELECT needs `viewer`; INSERT/UPDATE/DELETE on model data and project UPDATE
  need `editor` (an analyst inserts only a run of a team scenario and its
  series, § Analysts); member management and project delete need `owner`. Creating a
  project needs only `created_by` = the current user.
- `run_nomination` (the evidence history): SELECT needs `viewer`, INSERT
  `editor`; there is no UPDATE or DELETE for anyone (see § Evidence nomination
  above).
- `run_uncertainty` (uncertainty ensembles): SELECT needs `viewer`, INSERT and
  the one completing UPDATE `editor`; no DELETE for anyone (see § Uncertainty
  bands above).
- `job` (the background job queue): SELECT needs `viewer`; INSERT needs
  `editor` and `acting_user_id` = the current user; no UPDATE or DELETE for
  anyone (see § Jobs below).
- `project_import` (import reports): SELECT needs `viewer`; INSERT needs
  `owner`, as yourself, and only in the transaction that created the project;
  no UPDATE or DELETE for anyone (see § Import reports above).
- `scenario`: SELECT needs `viewer`, INSERT / UPDATE / DELETE `editor`; a
  submitted scenario is frozen by trigger (see § Scenarios above).
- Farmers (`farmer` role, 020): the extra farm-scoped `SELECT` policies of
  § Farmers above; `farm_link`: viewers read every link, a farmer their own,
  owners change them.
- Publications (022): `run_publication` read by any member, farmers
  included, written by editors, deleted by owners; `publication_farm` read by
  viewers and the linked farmers, inserted by editors, never changed (see
  § Publications above).
- Share links (025): `share_link` read, created and revoked by owners only,
  never deleted; the public reads only through `app_share_view` /
  `app_share_series` (see § Share links above).
- API keys (039): `api_key` read, created and revoked by owners only, never
  deleted. A key request (no user) writes its own project's allowed series
  and adds audit events naming itself, nothing else (see § API keys above).
- `team` / `team_member`: members read (`app_team_role()` not null); admins
  rename, delete and manage members; anyone may leave.
- A project you are not a member of is simply **invisible**: the API returns
  `404`, never `403`, so it doesn't reveal that the project exists.
- **Cross-project references are blocked** by `assert_same_project()` triggers.
  An editor of project A cannot attach a crop area, transfer or downstream link
  to a node or crop id that belongs to project B, even if they know the UUID.
  A run series names a node of its own run's snapshot (`run_series_nodes_in_run`,
  024), a scenario's base run and a run's scenario are checked the same way
  (`scenario_guard`, `model_run_scenario_same_project`).
- RLS is `ENABLE`d but not `FORCE`d. The table owner (`water`) and the
  `SECURITY DEFINER` helpers bypass it on purpose, and `water_app` is never the
  owner.
- `app_user` is under RLS since `068_app_user_rls.sql`: your own row and the
  people you work with (`app_user_visible`), update your own row only; the
  pre-sign-in lookups are `SECURITY DEFINER` functions answering one account
  ([security.md § Authorization](./security.md#authorization-per-project-roles-enforced-by-postgres-rls)).
  In a project where you are only a farmer (073), the people you work with are
  just those your pages name: who published or last changed a publication,
  the author of a farm note on one of your farms, and whoever linked you; no
  other farmer or member. Where you are only an applicant (a `contributor`,
  076), the same, plus the owner, the other shared members and the deciding
  assessor of the applications you read (your own and those shared with you);
  no other applicant. `app_user_visible` runs per row of every `app_user`
  read, so each branch is an indexed lookup on the account id (every foreign
  key has a covering index) against your own projects; keep a new branch that
  way. The backend never selects `password_hash` into a response.
- Every view is `security_invoker`, so RLS applies through it (catalogue guard).

### Email tokens and invites (004_email.sql)

| Table / column | Holds |
| --- | --- |
| `app_user.email_verified_at` | When the address was confirmed; `NULL` = unverified (accounts that predate 004 were backfilled as verified) |
| `app_user.sessions_revoked_at` | Session watermark: sessions issued earlier are rejected (set by a password reset) |
| `email_token` | `user_id`, `purpose` (`verify` / `reset`), SHA-256 `token_hash`, `expires_at`, `created_at` |
| `email_change` | A pending change of an account's address (347): `user_id` (primary key, cascade: one pending change per account), `new_email` (citext), `token_hash` (the 32-byte SHA-256 of the link mailed to the new address, unique), `expires_at` (48 hours), `created_at`. RLS: the account's own rows only. Written by `app_issue_email_change` (a newer request replaces it) and consumed, once, when the link is used; gone with the account; left out of Download my data (`export.ts`: the new address isn't proven yet) ([security.md § Changing the email address](./security.md#changing-the-email-address)) |
| `account_mail_quota` (078) | One row per reset or verification email sent: `user_id` (cascade), `device` (`NULL` for the address's shared count, else the `wm_device` cookie's random id), `sent_at`. For the daily cap; rows older than 24 hours are deleted on the next issue |
| `dem_attempt` (184, 307) | One row per elevation-model request (delineate, start, divide; `channels` for a computed channel tile since 307): `user_id` (cascade), `kind`, `started_at`, `finished_at`. For the account's caps, two pools that never touch: `channels` (2 running, 150 an hour) and every other kind (2 running, 60 an hour); rows older than a day are deleted on the next attempt. SECURITY DEFINER access only (`app_dem_attempt`, `app_dem_attempt_done`) |
| `invite` | Pending invitation: `email`, either `project_id` + `project_role` or `team_id` + `team_role`, `invited_by`, `token_hash`, `expires_at`, `last_sent_at`, `locale` (a `language` code, the email's language, default `en`; 034, 080); unique per (project, email) / (team, email) |
| `invite_node` | The farms a pending **farmer** or **applicant** (`contributor`, 097) invite links once accepted (034): `invite_id` (cascade), `project_id`, `node_id` (cascade). A trigger allows only `farm` nodes on a `farmer` or `contributor` invite of the same project |
| `invite_throttle` (101) | The daily cap on adding people by email (issue #51): `bucket` (`user:<id>`, `project:<id>` or `team:<id>`), `window_start`, `attempts`. Deny-all RLS; only `app_invite_attempt` (SECURITY DEFINER, the project's owner or the team's admin) counts; rows go once their 24-hour window is over |
| `map_compute_throttle` (186) | The hourly cap on tracing a dam, counted before the work: `bucket` (`user:<id>:trace` or `project:<id>:trace`), `window_start`, `attempts`. Deny-all RLS; only `app_map_compute_attempt` (SECURITY DEFINER, an editor of the project) counts; rows go once their hour is over |
| `revoked_session` (102) | Sessions signed out with `POST /auth/logout` (issue #51): `user_id` (cascade) + `jti` (the key), `expires_at` (the token's own expiry), `revoked_at`. Deny-all RLS; `app_revoke_session` records one for the signed-in account (`app_claim_session`, 412, the same but saying whether this call recorded it: the sign-in challenge's single use) and `app_session_state` (read with the watermark on every request) checks it; rows go once expired, at the next sign-out |

- Tokens are only ever touched before sign-in, through `SECURITY DEFINER`
  functions: `app_issue_email_token()` (per-address cooldown, then the daily
  cap on `account_mail_quota`, per trusted device or shared since 078;
  returns `issued`, `cooldown` or `capped`; replaces older tokens of the
  purpose) and `app_consume_email_token()` (deletes = single
  use; `NULL` if unknown/expired; also clears tokens expired over 7 days). The RLS policies on `email_token` only allow
  a signed-in user their own rows.
- `invite` RLS: project owners (via `app_has_role(…, 'owner')`) or team admins
  (`app_team_role(…) = 'admin'`) read, create, refresh and delete; inserts and
  updates must leave `invited_by` = the current user. `app_invite_for_token()` answers the
  public "what is this link for?" lookup; `app_accept_invites(user, invite
  DEFAULT NULL)` (109: the second argument limits it to one invite) converts
  every live invite for the user's **verified** address into
  `project_member` / `team_member` rows, links the farms of each farmer or
  applicant invite (`farm_link` from `invite_node`, only where the membership
  really is the invite's role, 097: someone already on the project with
  another role keeps it and gets no link), records `member.added` and `farmer.linked` (cause `invite`),
  gives an account with no `locale` yet the `locale` of the most recently
  sent invite it accepts (050_user_locale.sql, WP-2.5; a chosen locale is
  never overwritten), and deletes those invites. It takes each invite in its
  own subtransaction (360_accept_invites_each): with no invite named, one
  refused by a Team's seats (334, `plan_limit`) is rolled back alone and
  stays pending while the rest are accepted; any other error, or any error
  with one invite named, is raised. Each of those functions,
  and `app_my_invites` / `app_accept_invite` (109), takes an invite only
  while its `invited_by` still holds owner on the project (directly or as
  the team's admin) or admin on the team (155_invite_sender_role.sql,
  `app_invite_sender_holds`, SECURITY INVOKER, not granted to `water_app`):
  an invite whose sender lost that role is kept, accepted by nobody, and
  flagged for the owners by `app_invite_sender_lapsed(invite)` (SECURITY
  DEFINER; NULL to anyone who can't see the invite) until one of them re-sends
  it (becoming its sender) or revokes it. Invites cascade away with their project or team,
  and with the account that sent them (`invited_by` cascade). An invite that
  lapsed unaccepted is listed as expired for 90 days past `expires_at`, then
  the job tick deletes it with its `invite_node` rows
  (`app_purge_invites(age)`, 048, `SECURITY DEFINER`; `invites.ts`
  `purgeInvites`, `INVITE_RETENTION_DAYS`): it holds the address of someone
  who never signed up.
- **Accepting an invitation** (109_invite_accept.sql, issue #136): every add
  by email is an invite, and a verified account joins only by accepting.
  Three SECURITY DEFINER functions, each keyed on the caller's own
  **verified** address (`app_current_user_id()`), since the invitee can't
  read the `invite` table under its RLS: `app_my_invites()` lists the
  caller's live invites (the target's name, the role, the sender's name, a
  farm invite's farm names) and nothing about anyone else; `app_accept_invite(id)`
  locks one of them and runs `app_accept_invites(caller, id)`, returning the
  project or team joined (no row: not theirs, expired or gone);
  `app_decline_invite(id)` deletes one and records `invite.declined` on its
  project with the masked address and no actor.
- `invite_node` RLS mirrors `invite`: project owners only, for every
  operation. Farmers never read it (the catalogue's "farmers never read"
  list).

### Sign-in lockout (005_login_throttle.sql)

| Table | Holds |
| --- | --- |
| `login_throttle` | One row per **typed email address** (not per account, so unknown addresses behave the same): `failures` since the last correct password, `locked_until`, `last_attempt_at` |
| `login_device_throttle` (070) | The same, per **(address, trusted device)**: the attempts of a browser holding a valid `wm_device` cookie for that address, so a stranger's lock on the shared row can't shut it out. `device` is the cookie's random id (its MAC is never stored) |

- Only touched through `SECURITY DEFINER` functions, before sign-in:
  `app_login_attempt(email, free, base, max)` counts the attempt (row lock, so
  parallel guesses are counted one by one) and returns the seconds left on a
  lock, and `app_login_succeeded(email)` deletes the row (correct password or
  password reset; since 070 it also deletes the address's device rows).
  `app_login_device_attempt(email, device, …)` and
  `app_login_device_succeeded(email, device)` are the per-device pair. A
  deny-all policy (`USING (false)`) closes direct access to both tables.
  Rows untouched for a day are deleted on the next attempt. Numbers:
  [security.md § Authentication](./security.md#authentication).

### Sign-up throttle (079_signup_throttle.sql)

| Table | Holds |
| --- | --- |
| `signup_throttle` | One row per `bucket`: `global` (every sign-up) or `client:` + the SHA-256 of a client address key (`http/clientAddress.ts`; the address itself is never stored), with its `window_start` and `attempts` in that window |

- Only touched through `app_signup_attempt(client, per_client, global, window)`
  (`SECURITY DEFINER`, row locks global first then the client's), which
  `POST /auth/register` calls before it looks at the address: it counts the
  attempt in both buckets and returns 0, or, when either is full, counts
  nothing and returns the seconds until that window ends. A client's row is
  deleted once its window is over (at the next sign-up); the global row is
  reset. Deny-all policy, as `login_throttle`. Numbers:
  [security.md § Password reset, email verification and invites](./security.md#password-reset-email-verification-and-invites).

### Display preferences (083_user_preferences.sql)

| Table | Holds |
| --- | --- |
| `user_preferences` | One row per account that saved any: `user_id` (primary key, cascade), `preferences` (jsonb, an object of at most 4 KB), `updated_at` |

- Today `preferences` is `{ hiddenTabs: [...] }`, the workspace sections the
  person hid from their sidebar ([ui.md § Tabs by role](./ui.md)); a missing
  or `null` `hiddenTabs` means they never chose, so the app's default applies
  (History and Applications hidden); later
  display choices (the roadmap's WP-1.26 unit preferences) join it as keys.
  The backend validates the shape (`auth/preferences.ts`, zod); the table
  keeps it an object of bounded size (`CHECK`).
- Its own table, not an `app_user` column, because `app_user`'s SELECT
  policy (068) lets you read the account of everyone you work with. Here one
  policy, `user_preferences_own` (`FOR ALL`, `user_id =
  app_current_user_id()` both ways), means your own row only: read, insert,
  update and delete. `water_app` has all four grants. Proven with positive
  controls in `src/auth/preferences.db.test.ts`.
- Goes with the account (cascade) and is in the data-subject export
  (`preferences`).

### Assistant usage (262_assistant_usage.sql, 324_assistant_turn_cost.sql, 336_assistant_dollar_caps.sql, 337_assistant_sast_day.sql, 361_assistant_month_counter.sql)

What the assistant costs, counted, and each running turn's reserved budget (issue #610; 264 added the reservations, issues #640 and #641; [api.md §
Assistant](./api.md#assistant), [security.md §
Assistant](./security.md#assistant)). No chat text is kept anywhere: the
page holds the conversation and sends it with each turn.

| Table | Holds |
| --- | --- |
| `assistant_usage` | One row per person per project per UTC month: `project_id` (cascade), `user_id` (set null), `month` (the month's first day), `input_tokens` (every input token, cache reads and writes included), `output_tokens`, `messages`, `updated_at`, and since 324 `cache_read_tokens` and `cache_write_tokens` (the part of `input_tokens` read from and written to the prompt cache), `cost_usd_micros` (the priced turns' cost in micro-USD) and `unpriced_turns` (turns not in it); unique on (`project_id`, `month`, `user_id`), which covers the project key, and indexes on `user_id` and `month` |
| `assistant_rate` | The hourly message cap: `user_id` (primary key, cascade), `window_start`, `messages`, a fixed one-hour window as `map_compute_throttle` (186); a row goes once its hour is over, at the person's next turn or the job tick |
| `assistant_reservation` | A running turn's reserved budget (264; every writer takes its locks in one order since 364, and BEFORE DELETE triggers on `app_user` and `team` lock the billing account first: billing.md § Lock order): `id`, `project_id` (cascade), `user_id` (set null), `month` (the UTC month it began in, which it counts against and is charged to), `reserved` (weighted tokens), `created_at`, `expires_at`; indexes on `project_id`, `user_id`, `month` and `expires_at`. Deleted when the turn is charged; converted into the usage row in full once expired. Owner-only: RLS on, no policy, no grant; since 336 `reserved_usd_micros` (the dollars its budget can cost at most; NULL for an unpriced model) and `day` (the SAST day it began since 337, a UTC day before; indexed) |
| `assistant_day_usage` | Each person's assistant day per billing account (336, the dollar caps; [billing.md § Assistant dollar caps](./billing.md#assistant-dollar-caps)): `billing_account_id` (cascade), `user_id` (cascade), `day` (the SAST day since 337; rows written before hold a UTC day, read as the same date), `messages` (counted at begin), `cost_usd_micros` (added at charge, or an expired reservation's dollars), `updated_at`; primary key (`billing_account_id`, `day`, `user_id`), which covers the account key, and indexes on `user_id` and `day`. A person reads their own rows (`assistant_day_usage_own`, SELECT only); only the definer functions write; purged with the usage rows (`app_purge_assistant`); in Download my data (`assistantDays`) |
| `assistant_month_counter` | Each billing account's recorded assistant cost per UTC month (361): `billing_account_id` (cascade), `month`, `cost_usd_micros`, the sum of its projects' `assistant_usage.cost_usd_micros`; primary key (`billing_account_id`, `month`), which covers the account key, and an index on `month` (the purge). Kept by triggers on `assistant_usage` and `project`; owner-only (RLS on, no policy, no grant) |
| `assistant_pool_counter` | The Free pool's recorded assistant cost (361): `period` (`month`: a UTC month from `assistant_usage`; `day`: a SAST day from `assistant_day_usage`), `start`, `cost_usd_micros`, over the accounts in `assistant_pool_member`; primary key (`period`, `start`). Kept by triggers; owner-only |
| `assistant_pool_member` | The billing accounts whose spend is in `assistant_pool_counter` (361): `billing_account_id` (primary key, cascade), kept in step with `assistant_pool_account` by `assistant_pool_sync` on every subscription change; owner-only. [billing.md § The counters](./billing.md#the-counters) |

- Every cap counts weighted tokens, `input + 5 × output`
  (`assistant_weighted`; assistant/config.ts `OUTPUT_TOKEN_WEIGHT`: output
  costs five times input on the Anthropic API). Three monthly caps read the month's
  rows: the project's (`ASSISTANT_TOKENS_PER_MONTH`, 2 M by default), the
  person's across projects (`ASSISTANT_TOKENS_PER_USER_MONTH`, 1 M) and the
  deployment's (`ASSISTANT_TOKENS_PER_MONTH_TOTAL`, 20 M locally; Terraform
  derives it from the assistant's dollar budget). The hourly cap is the
  person's, across projects (`ASSISTANT_MESSAGES_PER_HOUR`, 30).
- Written only through SECURITY DEFINER functions, each requiring the caller
  to be at least a viewer of the project (`42501` otherwise), so no one
  spends another project's budget: `app_assistant_begin(project,
  tokens_per_month, messages_per_hour, tokens_per_user_month,
  tokens_total_per_month, max_turn_tokens, min_turn_tokens,
  reservation_seconds)` (264) charges every expired reservation in full,
  checks the hourly cap, then whether the deployment's, the person's and the
  project's month each has at least `min_turn_tokens` left (the cap less the
  month's spend and every reservation in it), and only when all pass counts
  the message and reserves the turn's budget, the least of
  `max_turn_tokens` and the three months' remainders (outcome `ok`, `rate`,
  `total_budget`, `user_budget` or `budget`, with the seconds to wait, the
  three months' weighted totals, and on `ok` the `reservation_id` and
  `budget`). It takes a transaction-level advisory lock for the deployment,
  then one on the project, then the person's `assistant_rate` row
  (`FOR UPDATE`), in that order everywhere, so parallel turns are counted
  and reserved one by one and can't deadlock.
  `app_assistant_charge(project, reservation, input, output)` adds a
  finished turn's tokens in one upsert (parallel charges each count once) to
  the reservation's month and deletes the reservation, in one transaction;
  only the person who began it, on its project, may settle it (`42501`
  otherwise). A reservation already charged at its expiry gets the tokens
  added again (never counted short), and a NULL reservation charges this
  month (a viewer and above). It returns the three totals after it;
  `app_assistant_used(project)` reads them (`project_used`, `user_used`,
  `total_used`; the deployment's is a sum naming no one), reservations
  counted as spent. Spend and reservations are summed in one statement
  (`assistant_month_spent`), so a charge committing alongside is seen once.
  `app_assistant_day_meter(project, free_usd_micros_per_day,
  free_messages_per_day)` (350, its median the caller's own since 351;
  SECURITY DEFINER, STABLE) answers the status's day meter: one row (`kind`
  `free` or `trial`, the day's dollars and what's left of them, Free's
  messages left, the trial's whole allowance left (the account's, by
  nature), the caller's own median question over 30 SAST days on that
  account, never another member's) only with billing
  enforced, on a Free or reverse-trial account, to a viewer and above; no
  row otherwise ([billing.md § Assistant dollar
  caps](./billing.md#assistant-dollar-caps)).
- Each turn's cost (324, issue #641 Phase 1, shadow mode: recorded, no cap
  reads it). The backend prices the turn (`assistant/pricing.ts`: a
  per-model table of USD per million tokens, the Anthropic API's list
  prices (global routing, read 2026-12-01), with input, output, cache reads and cache writes each at
  their own rate; summed exactly and rounded up once to a whole micro-USD)
  and charges it with `app_assistant_charge(project, reservation, input,
  output, cache_read, cache_write, cost_usd_micros)`, which adds all of them
  to the row in the same upsert; the cache tokens are the part of `input`
  read and written (together no more than it, else `42501`), and a NULL
  cost (a model the table hasn't) adds 1 to `unpriced_turns` instead. The
  4-argument form stays for a backend released before 324: the same charge
  with no cache tokens, unpriced. A reservation charged in full at its
  expiry is unpriced too. The 7-argument form also returns
  `reservation_missing` (388): true when it was given a reservation id no
  row has (one already charged at its expiry), so the backend can log the
  double count (architecture.md § Assistant). So the month's cost is exact when
  `unpriced_turns` is 0, and a floor otherwise. The local providers (mock,
  Ollama) cost 0.
- `assistant_usage` is read-only to `water_app`: one SELECT policy,
  `assistant_usage_own` (`user_id = app_current_user_id()`), so a person
  reads their own rows (the export's `assistantUsage`) and the totals come
  only from the functions. `assistant_day_usage` (336) is the same: one
  SELECT policy, `assistant_day_usage_own`, the export's `assistantDays`,
  written only by the functions (`src/assistant/dollarCaps.db.test.ts`
  holds its positive control). `assistant_rate` has a deny-all policy, and
  `assistant_reservation` no policy and no grant (owner-only). Proven with
  positive controls in `src/assistant/assistant.db.test.ts`.
- Retention: the job tick calls `app_purge_assistant(13)` (the worker only;
  `jobs/runner.ts` `ASSISTANT_USAGE_RETENTION_MONTHS`), which deletes rate
  rows whose hour is over and usage rows of months before the last 13 (the
  current one included): a year of each project's spend to set against the
  bill. It charges every expired reservation in full first, as begin does.
- An account deletion clears `assistant_usage.user_id` (the spend stays
  counted against the project's month, without the name, until its
  retention ends) and removes the `assistant_rate` row. A reservation of a
  turn still running keeps counting with its `user_id` cleared, until it is
  charged or expires.

### Billing (323_billing.sql, 331_billing_rls_order.sql, 338_live_catchments.sql, 339_team_assistant_share.sql, 340_live_catchment_gaps.sql, 341_plan_pause.sql, 343_free_email_gate.sql, 344_trial_checkout.sql, 345_plan_keep_picker.sql, 346_billing_notices.sql, 347_email_change.sql, 348_email_gate_refusals.sql, 349_project_trial_end.sql, 350_assistant_day_meter.sql, 351_assistant_day_meter_own_median.sql)

Plans, who each project bills to, and monthly usage, in **shadow mode**
(issue #641 Phase 1): everything is counted, nothing is refused, and no
function here raises a limit error. Plan data is shown only to an account's
own person and its team's admins, and to a project's editors and owners;
never to a farmer, contributor or viewer.

| Table | Holds |
| --- | --- |
| `plan` | The tiers, `code` (`free`, `pro`, `team`) primary key, `name`, `price_monthly_minor`, `price_annual_minor` (ZAR cents), `currency` (`ZAR`), `limits`, `features`, `trial_days`, `active`. Written only by migrations; a signed-in person reads it (331; the public pricing route through `app_billing_plans()`) |
| `billing_account` | A person's or a team's: `id`, `kind` (`user`, `team`), `user_id` (cascade) or `team_id` (cascade), exactly one set and each unique (which covers both keys), `projects_created` (every project it has ever billed, Free's lifetime count), `external_customer_ref` (328: the payment provider's customer, Stripe's `cus_…`, unique, NULL until the first Stripe checkout; written only by `app_billing_set_customer_ref`), `assistant_member_max_pct` (336: the most of a Team account's monthly assistant dollars one person may use, 1–100, default 50; written only by `app_team_set_assistant_share` (339), for the team's admins), `over_free_since` (341: when the account, its plan ended, was first seen past Free's live catchments with billing enforced; the 14-day grace starts here; null within its plan, and always null in shadow mode, where the tick clears it, 409), `kept_project_id` (341: no foreign key, since every key to project cascades; a deleted project's id is never among the live ones; the catchment the owner keeps live, written only by `app_billing_keep_catchment`), `created_at` |
| `project_plan_pause` | A live catchment whose operations are paused past Free's limit after the grace (341, issue #641; [billing.md § Pausing after a downgrade](./billing.md#pausing-after-a-downgrade)): `project_id` (primary key, cascade), `paused_at`. A marker only: the feed scheduler, the automatic and forecast runs and the alert checks skip the project while it exists; nothing the user set is changed. Members read it (`app_has_role(…, 'viewer')`, SELECT only); written only by `app_plan_pause_sync` (owner-only), reached from the worker's `app_plan_pause_tick`, the subscription trigger and `app_billing_keep_catchment` |
| `subscription` | An account's plan over time: `billing_account_id` (cascade), `plan_code`, `status` (`trialing`, `active`, `past_due`, `lapsed` (405: past_due past the dunning limit, not live, revived by a payment), `canceled`, `expired`), `seats`, `period_start`, `period_end`, `trial_end`, `cancel_at_period_end`, `provider` (`mock`, `manual`, `stripe`), `external_ref` (unique per provider), `created_at`, `billing_interval` (332: `month` or `year`, null before 332, for the staff grant and when the provider's isn't a plain month or year), `past_due_since` and `price_minor` (405: when it went past_due; the recurring total last accepted, [billing.md § Price check](./billing.md#price-check)). A partial unique index, `subscription_one_live_per_account`, allows one live (trialing, active, past_due) row per account; canceled and expired rows stay as history, so an account can take the same plan again. **No live subscription means Free** |
| `usage_counter` | Monthly counts per account: (`billing_account_id`, `kind` (`reports`, `packs_issued`), `month`) primary key, `qty`. `month` is the first day of the month in Africa/Johannesburg (`app_billing_month()`). A report's count is written by `app_report_count_usage(report)` (408: the requester, in the transaction that queued it, once) and given back, never below 0, when the report ends failed (`report_usage_refund` on `report`, `job_report_usage_refund` on `job`, the tick's `app_report_usage_refund_silent()`), to the account and month recorded in `report_usage` ([billing.md § Shadow mode](./billing.md#shadow-mode)) |
| `report_usage` | Where each report was counted (408, issue #939): `report_id` (primary key, cascade from `report`), `billing_account_id` (set null, indexed), `month` (the SAST month counted), `refunded_at` (when the count was given back because the report ended failed; cleared if it finished after all). Owner only: RLS on, no policy, no privilege to `water_app` (the catalogue's `OWNER_ONLY`), so the project's viewers, who read `report`, never see the account; written only by `app_report_count_usage` and the refund triggers (`report_usage_refund` on `report`, `job_report_usage_refund` on `job`) and the tick's `app_report_usage_refund_silent()` |
| `first_manual_run` | When each person's first manual run was saved (407, issue #939): `user_id` (primary key, cascade from `app_user`), `first_run_at`. Written once by the `AFTER INSERT` trigger on `model_run` (`first_manual_run_record`, SECURITY DEFINER, `trigger = 'manual'` with a creator), `ON CONFLICT DO NOTHING`, so later runs never move it and deleting runs never removes it; backfilled from the manual runs stored when 407 ran. Owner only: RLS on, no policy, no privilege to `water_app` (the catalogue's `OWNER_ONLY`); read by `billing_metrics_people` (activation) and the person's export (`app_subject_first_manual_run()`, the caller's own row) |
| `renewal_notice` | The annual renewal notice's sent-log (329, CPA s14): (`subscription_id` (cascade), `period_end`) primary key, so one notice per subscription and period ever; `user_id` (cascade, indexed), `status` (`pending`, `sending`, `sent`, `skipped`, `failed`), `attempts`, `created_at`, `claimed_at`, `locked_until`, `sent_at`, `settled_at`, `reason`. Written only by the worker's `app_renewal_notice_queue`, `_claim` and `_finish` (`alert_worker_context`); `water_app` reads its own rows (`renewal_notice_own`). Never purged: it is the record that the notice went ([billing.md § Renewal notice](./billing.md#renewal-notice)) |
| `billing_notice` | The owners' plan emails' sent-log (346, issue #641): (`billing_account_id` (cascade), `kind` (`grace`, `paused`, `trial_ending`), `about` (the occurrence: `over_free_since` or `trial_end`), `user_id` (cascade, indexed)) primary key, so one email per occurrence and recipient ever; `status` (`pending`, `sending`, `sent`, `skipped`, `failed`), `attempts`, `created_at`, `claimed_at`, `locked_until`, `sent_at`, `settled_at`, `reason`. Written only by the worker's `app_billing_notice_queue`, `_claim` and `_finish` (`alert_worker_context`); `water_app` reads its own rows (`billing_notice_own`). Never purged: it is the record that the email went ([billing.md § Plan emails](./billing.md#plan-emails)). `app_plan_pause_preview(account)` gives the account's owner 341's order of its live catchments (kept, paused), with no id for one they can't read |
| `billing_grant_log` | The staff grant's audit log (330, issue #641): `id`, `billing_account_id` (cascade; indexed with `created_at`), `subscription_id` (set null, indexed), `action` (`grant`, `revoke`, `expire`), `plan_code`, `until` (the grant's end, null for until revoked; for a revoke, when), `reason` (1–500 characters), `granted_by` (the operator's name, `expiry`, `invoice` for a paid B2B invoice's grant, `reverse trial`, or `checkout` for a reverse trial a paid plan ended, 344), `created_at`. Append-only: written only by `app_staff_grant_plan` and `app_staff_revoke_grant` (the schema owner's, caller's rights, revoked from `water_app` and PUBLIC), the worker's `app_staff_grant_expire` (`alert_worker_context`) and, for a paid B2B invoice, `app_billing_apply` (335, no user); `water_app` reads the rows of accounts it may read (`app_billing_account_readable`). A grant is a `provider = 'manual'` subscription; the partial index `subscription_manual_end_idx` serves the expiry scan ([billing.md § Staff grants](./billing.md#staff-grants)) |
| `reverse_trial_claim` | One row per canonical email that has had the Pro reverse trial, ever (342, issue #641): `email_hash` (primary key, `bytea`, the 32-byte SHA-256 of the canonical address, `CHECK (octet_length = 32)` like every stored digest), `claimed_at`. No address and no foreign key, so it outlives the account. Owner only: RLS on, no policy, no privilege to `water_app` (the catalogue's `OWNER_ONLY`); written only by `app_reverse_trial_start()` (397; SECURITY DEFINER, the caller's own verified account, claiming the SHA-256 of `canonical_email` of the caller's own current address, worked out in the function so no caller names an address; 342's `app_reverse_trial_start(text)` remains for an older backend during a release and ignores its hash: `unverified`, `live`, `claimed` or `started`, which writes a `manual` `trialing` Pro subscription for `plan.trial_days` and a `billing_grant_log` grant by `reverse trial`); read only by `app_subject_reverse_trial` (396, the data export: the caller's own row, by the SHA-256 of `canonical_email` of their current address; `canonical_email` folds A-Z and trims ASCII whitespace only, as `canonicalEmail` does since 397, so the two agree on non-ASCII addresses). `app_reverse_trial_expire` (the worker's, `alert_worker_context`) moves trials past `trial_end` to `expired` and logs it; the partial index `subscription_reverse_trial_end_idx` serves that scan. A reverse trial is a `manual` + `trialing` subscription (`subscription_reverse_trial`) ([billing.md § The reverse trial](./billing.md#the-reverse-trial-built-off)) |
| `email_gate_refusal` | Refusals by Free's verified-email gate per SAST day (348, issue #641): `day` (Africa/Johannesburg), `code` (`email_unverified` or `email_disposable`), `feature` (`assistant` or `feeds`), `refusals`; primary key (`day`, `code`, `feature`). Counts only: no address, domain, person or project, so no erasure path. Owner only: RLS on, no policy, no privilege to `water_app` (the catalogue's `OWNER_ONLY`); written only by `app_email_gate_refused(code, feature)` (SECURITY DEFINER, executable by `water_app`, called with no user on its own connection by `billing/emailGate.ts`, since the refusal rolls the route's transaction back); read by the owner's abuse report (`billing/gatherReport.ts`; [billing.md § Metrics and the abuse report](./billing.md#metrics-and-the-abuse-report)) |

- `plan.limits` is a closed key set, because SQL reads it:
  `app_plan_limits_valid` (a CHECK) requires exactly `catchments`,
  `editors_per_project`, `live_catchments`, `reports_per_month`,
  `packs_included_per_month`, `seats_included`,
  `assistant_usd_micros_per_month` and `assistant_usd_micros_per_seat_month`,
  each a whole number ≥ 0 or JSON `null` (unlimited). Seeded: Free R0;
  Pro R899 / R8,990 (15 catchments, 5 editors, $15 assistant); Team
  R2,499 / R24,990 (50 catchments, 3 seats, 3 packs a month, $15 a seat).
- `project.billing_account_id` (nullable, set null, indexed): a team
  project bills to its team's account, any other to its creator's (one leaving a team: to its creator while still a direct owner, else to the owner taking it out; 400, [billing.md § Who the plan belongs to](./billing.md#who-the-plan-belongs-to)).
  Backfilled by `billing_backfill()` (owner-only, idempotent); set on insert
  and on a move into or out of a team by `project_billing_account_set`
  (SECURITY DEFINER; it makes the account if missing and counts the project
  on it). `water_app` can't write the column itself
  (`project_billing_account_guard`, `42501`). Before it, as `water_app`,
  `project_billing_account_admit` (331, caller's rights, `42501`) refuses a
  new project whose maker isn't the signed-in person, or one landing in a
  team they have no role in, so the definer trigger never makes an account
  for a row RLS would refuse (and RLS's refusal stays a 403, not the
  account's foreign key).
- `water_app` has SELECT only on all four tables. RLS: `plan` for any signed-in person (331; not an API key's session);
  `billing_account` for its person and its team's admins;
  `subscription` and `usage_counter` through `app_billing_account_readable`
  (the same rule). Writes go through SECURITY DEFINER functions only.
- Functions (all SECURITY DEFINER, pinned `search_path`, granted to
  `water_app`):
  - `app_billing_plans() → SETOF plan`: the active plans, for anyone.
  - `app_billing_customer_ref(account) → text` (328): the account's provider
    customer; NULL unless the caller is its person or an admin of its team.
  - `app_billing_set_customer_ref(account, ref) → text` (328): stores the
    customer only while none is stored (the first wins) and answers the
    stored one; NULL for anyone else. Checkout calls it after Stripe makes the
    customer.
  - `app_billing_live_subscription_ref(account) → jsonb` (333):
    `{ provider, externalRef }` of the account's live subscription, NULL with
    none or unless the caller is its person or an admin of its team. The
    seat change reads it to reach the provider's subscription and to refuse
    a staff grant (billing.md § Changing a Team's seats).
  - `app_my_billing_account() → uuid`: the caller's own account, made if
    missing; NULL with no signed-in user.
  - `app_team_billing_account(team) → uuid`: the team's account, made if
    missing, for a team admin; NULL for anyone else.
  - `app_account_plan(account) → jsonb`: the account, its plan, its live
    subscription and this month's usage (`catchments`: projects it bills;
    `reports`, `packsIssued`: the counters; `assistantTokens`: weighted
    tokens summed from `assistant_usage` through
    `project.billing_account_id`, in that table's UTC month), each with its
    limit, and `assistantCost` (324: the same rows' `cost_usd_micros` and
    `unpriced_turns` summed, beside the plan's dollar allowance:
    `assistant_usd_micros_per_month`, or `assistant_usd_micros_per_seat_month`
    × the seats, the live subscription's but never fewer than
    `seats_included`); 332 adds the subscription's `interval` and, on a
    team's account, `team.editorCount` (the distinct people with editor or
    owner on the team's projects: its members and admins, and direct editors
    and owners of its projects, each once; viewers, contributors and farmers
    hold no seat; 334 reads it from `app_team_seats_in_use`); NULL unless the caller is the account's person or an admin of its
    team. Shape in [api.md](./api.md).
  - `app_team_seats_in_use(team) → bigint` (334): the one definition of a
    team's editor seats in use: its members and admins and the direct
    editors and owners of its projects (`team_id` = the team, or billed to
    the team's account), each once. Owner-only (no grant to `water_app`):
    `app_account_plan` and the seat guard call it.
  - Team seat guard (334): `app_team_seat_guard(team)` and the AFTER
    triggers `team_member_seat_guard` (INSERT or role change to member or
    admin), `project_member_seat_guard` (INSERT or role change to editor or
    owner on a team's project) and `project_team_seat_guard` (a project's
    `team_id` changing to a team). Only for a change that gives someone a
    seat they don't already hold, and only when the transaction's
    `app.billing_enforced` is `on`: under
    `pg_advisory_xact_lock(hashtext('billing:' || account))` it reads the
    live Team subscription's paid seats (`seats`, never fewer than
    `seats_included`) and raises `23514` with constraint `plan_limit` when
    the seats in use pass them. No live subscription, or one on another
    plan: no cap. Owner-only functions; [billing.md § Team seats](./billing.md#team-seats).
  - Live catchments (338): a project is live when it has an enabled
    `data_feed` or `alert_rule`, `settings.autoRun.enabled` on, or any
    `run_publication` (derived; no column). `app_project_live_except(project,
    feed, rule, publication, skip_settings)`, `app_live_catchments_in_use(account)`
    and `app_live_catchment_guard(project)`, owner-only; the AFTER triggers
    `data_feed_live_guard`, `alert_rule_live_guard` (INSERT or `enabled` on),
    `run_publication_live_guard` (INSERT) and `project_auto_run_live_guard`
    (automatic runs off to on) call the guard only for a change that makes a
    project live that wasn't, and only when `app.billing_enforced` is `on`:
    under the account's billing advisory lock it reads the plan's
    `live_catchments` (no live subscription = Free, 1) and raises `23514`
    with constraint `plan_limit` (DETAIL key `live_catchments`) past it.
    340 adds `project_live_start_off` (BEFORE INSERT on `project`, after
    `project_billing_account_set` by name: with enforcement on, a new
    project with automatic runs on, on an account at its limit, starts with
    `settings.autoRun.enabled` false, never refused) and
    `project_move_live_guard` (AFTER UPDATE OF `team_id`,
    `billing_account_id`: a live project moving to another account calls the
    guard), both owner-only, and `app_account_plan`'s
    `usage.liveCatchments { used, limit }`.
    [billing.md § Live catchments (Free)](./billing.md#live-catchments-free).
  - `app_free_email_gate(project) → jsonb` (343): NULL unless
    `app.billing_enforced` is `on`, the caller is a member of the project
    (`app_project_role`) and its billing account has no live subscription
    (Free); then the caller's own `{ email, verified }`. Definer, executable
    by `water_app`; the routes refuse an unverified or disposable address
    ([billing.md § Verified email on Free](./billing.md#verified-email-on-free)).
  - `app_project_trial_end(project) → timestamptz` (349): the `trial_end`
    of the live `manual` + `trialing` subscription (a reverse trial) of the
    account the project bills to; NULL for no trial, a missing project, or a
    caller who can't read that account (`app_billing_account_readable`: its
    person, or a team admin). Definer, stable, read-only, executable by
    `water_app`; the project's `planTrialEnd`
    ([billing.md § The reverse trial](./billing.md#the-reverse-trial)).
  - `app_entitlements(project) → jsonb`: `{ plan, limits, features,
    status }` for an editor or owner; NULL for anyone else.
  - `app_usage_add(project, kind, qty = 1)`: adds to the project's
    account's counter for this SAST month; any role on the project
    (`42501` otherwise), an unknown kind or `qty < 1` is `22023`. A project
    with no account counts nowhere. Never refuses for a limit.
- Projects have no archived state yet, so `catchments.used` counts every
  project the account bills.
- Account deletion: the person's `billing_account` goes with the
  `app_user` row, its subscriptions and counters with it; the projects it
  billed stay, with `billing_account_id` cleared (a co-owner's account
  doesn't take them over; moving a project's billing owner is later work).
  Deleting a team does the same for the team's account, and its projects
  (moved out of the team by the key's set null) bill to their creators.
  Tested in `src/billing/billing.db.test.ts`.
- Metrics (325_billing_metrics): two **owner-only** functions for the
  operator's report (`pnpm dev:billing:report`, [billing.md § Metrics and
  the abuse report](./billing.md#metrics-and-the-abuse-report)). Caller's
  rights (not SECURITY DEFINER), EXECUTE revoked from PUBLIC and
  `water_app` (a call as `water_app` is `42501`), pinned `search_path`:
  - `billing_metrics_accounts(month) → TABLE`: per billing account, its
    plan today, when its person or team started, its catchments today, and
    the month's runs (`model_run.created_at` in the SAST month; `trigger`
    `manual` only since 402, so a live catchment's automatic runs aren't
    activity), reports
    (`usage_counter`) and assistant cost, unpriced turns and latest spend
    (`assistant_usage`, its UTC month).
  - `billing_metrics_people(month) → TABLE`: per person, the address,
    sign-up, verified or not, first run (a `manual` one, 402, from `first_manual_run` since 407, so deleted runs don't hide it), and whether the sign-up's SAST
    month is `month` and its SAST day.
  The month's edges are Africa/Johannesburg's whatever the session's time
  zone (`src/billing/metrics.db.test.ts`).

### Billing events (326_billing_events.sql)

The billing provider's webhook (issue #641 Phase 3; the route and its
signature check are in [billing.md](./billing.md)) writes subscriptions
through one function, which is the **only writer of subscription status**.

| Table | Holds |
| --- | --- |
| `billing_event` | One row per event acted on: (`provider` (`mock`, `manual`, `stripe`), `event_id`) primary key, `type`, `received_at`, `account_id` (set null when the account goes; indexed), `outcome` (`applied`, `recorded`, `conflict`, `unknown_account`; 327 added `stale`; 352 `orphan_pending` and `orphan_refunded`). 399 added `external_ref`: the subscription id an applied-type event named (null for the record-only types), so a delete that arrives before its subscription keeps the late `created` from going live; a partial index on (`provider`, `external_ref`) over the deletes. **Owner-only**: RLS on, no policy, no privilege for `water_app`; only `app_billing_apply` and 352's orphan functions write it. Indexed on `received_at`, which the tick's purge reads: rows received more than 90 days ago are deleted (327 `app_purge_billing_events`, worker context only, never under 4 days, past Stripe's 3-day redelivery window) |
| `billing_conflict` | 406 (issue #928): one row per subscription event `app_billing_apply` refused for its price: `id`, `billing_account_id` (cascade; indexed), `provider`, `external_ref`, `event_id` (unique per provider), `reason` (`unpriced`, `discount`, `currency`, `interval`, `amount`), `plan_code`, `billing_interval`, `seats`, `amount_minor`, `currency`, `expected_minor`, `held`, `event_created` (425: the refused event's own time, null without one; an older update for the ref is then `stale`), `created_at`, `resolved_at`, `resolved_by` and `resolution` (all three set together: `event` when a later event for the ref applies, else the operator by hand through `app_billing_conflict_resolve`, schema owner only; a partial index over the open rows). **Owner-only**: RLS on, no policy, no privilege for `water_app`; read by `pnpm dev:billing:report`. Resolved rows go 90 days after resolution with `app_purge_billing_events` ([billing.md § Price check](./billing.md#price-check)) |
| `subscription.billing_interval` (332) | How often the subscription bills (`month`, `year`), from the payload's `interval`: absent keeps the stored value, `null` clears it, anything else is `invalid`. The plan page works out the subscription's total from it ([billing.md § Billing interval and editor count](./billing.md#billing-interval-and-editor-count)) |
| `subscription.last_event_at` (327) | The provider's time (`eventCreated`) of the newest event applied to the subscription; null before 327, for the staff grant, and while no event carried a time. Bookkeeping for ordering, not in "Download my data" |

`app_billing_apply(provider, event_id, type, payload jsonb) → text`
(SECURITY DEFINER, pinned `search_path`, granted to `water_app`) runs with
**no user**: the route calls it inside `withoutUser`, like the job tick, and
it raises `42501` inside a user's or an API key's transaction. The payload
is the route's normalised one, never a raw provider object:
`{ accountId, planCode, status, seats, periodStart, periodEnd, trialEnd,
cancelAtPeriodEnd, externalRef, interval?, eventCreated? }` (`interval`: `month`, `year` or `null`, 332), timestamps as ISO 8601 with an offset.

- It checks the arguments and the payload first, and answers `invalid`
  without recording anything (so the provider's retry of a corrected event
  isn't taken for a duplicate). It never raises on a bad payload.
- Then it inserts the `billing_event` row; a (provider, event_id) already
  there answers `duplicate` and changes nothing.
- `subscription.updated` (and `subscription.created`, the same) upserts the
  subscription by (provider, `external_ref`) under a lock on the account
  (344: the account's billing advisory lock, then its row).
  `subscription.deleted` (needs only `accountId` and `externalRef`) sets it
  `canceled`; a ref we don't hold, or one already ended, is `recorded`. Any
  other type is only `recorded`, with its `accountId` if it names a known
  one.
- `conflict`, changing nothing: the ref belongs to another account; a live
  status would make a second live subscription on the account under another
  ref (the one-live index, 323); or a live status for a ref already
  `canceled` or `expired` (a late or out-of-order update after its delete),
  or for a ref not held yet whose `subscription.deleted` is already recorded
  (399: the delete arrived first).
  The exception (344): a live Pro or Team subscription from `mock` or
  `stripe` ends the account's reverse trial (`manual` + `trialing`) in the
  same transaction, `expired` with its end moved to now and logged in
  `billing_grant_log` as an `expire` by `checkout`, then is written.
- `unknown_account`: no such billing account.
- `stale` (327), changing nothing: an update whose `eventCreated` is older
  than the subscription's `last_event_at`. An equal time applies (the later
  arrival wins, since Stripe's times are whole seconds). An update with no
  time applies in arrival order and leaves `last_event_at` as it was. A
  delete is never stale. A malformed time is `invalid`.
- `conflict`, `unknown_account` and `stale` are recorded, so a replay is `duplicate`.
- Tested in `src/billing/apply.db.test.ts`.

An orphan (352, [billing.md § The route](./billing.md#the-route)): a
subscription for an account that is gone. Two functions, SECURITY DEFINER,
pinned `search_path`, granted to `water_app`, `42501` inside a user's or an
API key's transaction, as `app_billing_apply`:

- `app_billing_orphan_claim(provider, event_id, first boolean) → boolean`.
  With `first` (the route calls it in `app_billing_apply`'s transaction, after
  this delivery inserted the row), an `unknown_account` row or a
  `checkout.completed` row `recorded` with no account becomes
  `orphan_pending`, answering true. Without it (a redelivery), true only for
  a row already `orphan_pending`.
- `app_billing_orphan_done(provider, event_id, outcome) → boolean`:
  `orphan_pending` becomes `orphan_refunded` once the provider has cancelled
  and refunded, or `orphan_skipped_old` when the provider had it ended and
  its first invoice was paid before the refund window, so nothing was done
  (billing.md § Deleting an account); any other outcome raises `22023`.
- Tested in `src/billing/orphan.db.test.ts`.

### Two-step sign-in (150_mfa.sql, 206_mfa_email_code.sql)

| Table | Holds |
| --- | --- |
| `user_totp` | One row per account with an authenticator: `user_id` (primary key, cascade), `secret_enc` (the TOTP secret sealed by the backend, AES-256-GCM under `APP_ENCRYPTION_KEY` with the account id as authenticated data; `auth/secretBox.ts`), `confirmed_at` (null while enrolment waits for its first code; an unconfirmed row signs nobody in and satisfies no requirement), `last_used_step` (the last 30-second step a code was accepted for; earlier or equal steps are refused, so a code can't be replayed), `created_at` |
| `user_recovery_code` | The account's unused recovery codes: `(user_id, code_hash)` (primary key; SHA-256 of the normalised code, 32 bytes), `created_at`. Ten at a time; a used one is deleted, a new set replaces the old |
| `mfa_throttle` | The code throttle, per account: `user_id` (primary key, cascade), `failures`, `locked_until`, `last_attempt_at`. Deny-all policy; only `app_mfa_attempt(free, base, max)` and `app_mfa_succeeded()` (SECURITY DEFINER, the current user only) touch it, like `login_throttle` |
| `account_security_event` | The account's own security log: `id`, `user_id` (cascade), `kind` (`mfa.enrolled`, `mfa.disabled` (the authenticator removed), `mfa.recovery_used`, `mfa.recovery_regenerated`, and since 206 `mfa.email_enrolled`, `mfa.email_disabled`), `created_at`. Append-only |
| `user_email_otp` | Codes by email (206): one row per account that turned them on: `user_id` (primary key, cascade), `confirmed_at` (null while the first emailed code is awaited; an unconfirmed row signs nobody in and satisfies no requirement), `created_at` |
| `mfa_email_code` | The live emailed code (206), one per account: `user_id` (primary key, cascade), `code_hash` (HMAC-SHA256 under a key derived from `APP_ENCRYPTION_KEY`, over the account, the purpose and the code; 32 bytes; null once used), `purpose` (`enrol` or `use`), `expires_at` (10 minutes after the send); all three null together. The row stays as the send limit's lock. Deny-all; only `app_mfa_email_send(hash, purpose, ttl, gap, per_hour)`, `app_mfa_email_use(hash, purpose)` (SECURITY DEFINER, the current user only) and the removals (`mfa_remove_factor(s)`, 205 replaced in 206, which void it with the factor) touch it |
| `mfa_email_send` | When codes were emailed (206), for the send limits (a minute apart, five an hour): `id`, `user_id` (cascade; index `(user_id, sent_at)`), `sent_at` (index, for the day-old prune). Deny-all; only `app_mfa_email_send` writes it |

- RLS: `user_totp` and `user_email_otp` are the account's own row for
  every command (`user_totp_own`, `user_email_otp_own`);
  `user_recovery_code` its own rows for select, insert and delete (no
  update grant); `account_security_event` its own rows for select and
  insert only (no update or delete grant, even for its owner);
  `mfa_throttle`, `mfa_email_code` and `mfa_email_send` deny-all. Proven
  with positive controls in `src/auth/mfa.db.test.ts` and
  `src/auth/mfa-email.db.test.ts`.
- "Is two-step on" is one test, SQL `mfa_has_factor(p_user)` (205, replaced
  in 206 to count codes by email), which `hasConfirmedFactor`
  (`auth/stepUp.ts`) calls: a confirmed `user_totp` or `user_email_otp`
  row. Invoker's rights and granted to `water_app`, so from the API RLS
  limits it to the caller's own rows, while the definer functions of 205
  call it for any account. Recovery codes are one set
  per account, made when the first factor is confirmed and deleted with the
  last.
- `audit_event` isn't used for these: it is a project's log (`project_id`
  not null), and these events belong to no project.
- All seven go with the account (cascade). The data-subject export has
  `twoStepSignIn` (when the authenticator was added and confirmed, and how
  many recovery codes are left, never the secret or the hashes),
  `twoStepEmail` (the same for codes by email, never the code or the send
  log) and `securityEvents`.
- The session JWT's `amr` (`["pwd"]` or `["pwd", "otp"]`) is not stored:
  the requirement reads it from the request ([security.md § Two-step
  sign-in](./security.md#two-step-sign-in)).

### Requiring two-step sign-in (204_mfa_opt_in.sql)

Opt-in per project and team since the operator's decision of 2026-10-08
([security.md § Two-step sign-in](./security.md#two-step-sign-in)).

- `project.require_mfa`, `team.require_mfa` (boolean, not null, default
  `false`): the project's owner actions (and a run's sign-off), or the
  team's admin actions and the owner actions on every team project, need a
  session signed in with a code. Every member reads them; an owner changes
  the project's (`project_require_mfa_guard` refuses water_app's change by
  anyone below owner, since `project_update` lets an editor update the
  row), a team admin the team's (`team_update` is admin-only). The API
  refuses turning one on to someone not signed in with a second factor.
- `app_project_requires_mfa(project)` (SECURITY DEFINER, `search_path`
  pinned, EXECUTE to water_app only): the project's setting or its team's,
  null for a non-member. A definer, because someone shared a team project
  directly can't read the team row (`team_select`) and must still be held
  to it.
- Changes are audited: `project.mfa_requirement` (`{ on }`) and
  `team.mfa_requirement` (`{ teamId, team, on }`, on each of the team's
  projects). Neither is a model input, so neither moves the project's
  `updated_at`; a copy and the project document don't carry it.

### Recovering a lost second factor (205_mfa_recovery.sql)

| Table | Holds |
| --- | --- |
| `mfa_reset` | A person's request to remove their lost factor: `id`, `user_id` (cascade), `requested_at`, `confirm_hash` (SHA-256 of the emailed confirmation token; cleared once used or ended), `confirm_expires_at` (1 hour), `confirmed_at` and `effective_at` (the link was followed: the 3-day wait ends then), `notified_at` (the last email of the wait), `ended_at` and `end_reason` (`completed`, `cancel_link`, `code_used`, `factor_removed`, `unconfirmed`). One not-ended row per account (partial unique index) |
| `mfa_reset_cancel` | The cancel links: `token_hash` (primary key, SHA-256), `reset_id` (cascade), `created_at`. One per email of the wait (the start and each reminder), all valid until the reset ends, then deleted |
| `mfa_reset_quota` | The cap on asking: `user_id` (cascade), `sent_at`; 3 in 24 hours, rows gone after a day |

- RLS: `mfa_reset` is the person's own to **read** (`mfa_reset_own_select`)
  and nobody's to write: `water_app` has only `SELECT`, so no one can move
  `effective_at` to skip the wait. `mfa_reset_cancel` and `mfa_reset_quota`
  are owner-only (RLS on, no policy, no grant). Every write goes through a
  SECURITY DEFINER function that checks the state it moves from:
  `app_mfa_reset_request` (as the person, with a live sign-in challenge;
  `issued`, `pending`, `capped` or `not_enrolled`), `app_mfa_reset_confirm`
  and `app_mfa_reset_cancel` (the emailed tokens, no person),
  `app_mfa_reset_cancel_own` (a code was just given), `app_mfa_reset_due`,
  `app_mfa_reset_remind`, `app_mfa_reset_complete` and
  `app_mfa_reset_purge` (the tick; completing refuses a reset whose
  `effective_at` hasn't passed), `app_mfa_team_reset` (a team admin, for a
  member of their team below admin, never themselves and never another
  admin: `co_admin`) and `app_mfa_remove_own_factor(method, watermark)`
  (the owner turning one factor off). Proven with positive controls in
  `src/auth/mfa-reset.db.test.ts`.
- **Two functions remove second factors, and nothing else does** (neither
  granted to `water_app`; the functions above call them, the operator as the
  schema owner): `mfa_remove_factors(p_user, p_watermark)` deletes every
  factor of the account (`user_totp`, `user_email_otp` and its live
  `mfa_email_code`, and `user_recovery_code`), ends a waiting reset
  (`factor_removed`) and moves `sessions_revoked_at` to the watermark;
  `mfa_remove_factor(p_user, method, p_watermark)` deletes one factor
  (`totp` or `email`), keeps the recovery codes while another factor is
  still on, moves the watermark, and with the last factor falls through to
  `mfa_remove_factors`. A waiting reset survives the removal of one factor
  of two at this layer; the routes that call it took a right code first,
  which ends the reset (`code_used`) on its own. A new kind of factor is
  added to these two and to `mfa_has_factor`. The send log
  (`mfa_email_send`) is kept, so a removal can't reset the send limits.
- `account_security_event.kind` gains `mfa.reset_requested`,
  `mfa.reset_confirmed`, `mfa.reset_cancelled`, `mfa.reset_completed` and
  `mfa.reset_by_admin`, `mfa.reset_by_operator` (206 keeps them beside
  its own two); a team admin's reset is also `team_member.mfa_reset`
  on each of the team's projects (§ Change history).
- Retention: an ended reset is deleted 90 days after it ended (the tick,
  `app_mfa_reset_purge`); the security log keeps that it happened. The
  data-subject export has `twoStepSignInResets` (the dates and how each
  ended, never a hash).

### Languages (080_language.sql)

| Table | Holds |
| --- | --- |
| `language` | One row per language a person or an invite can have: `code`, a BCP 47 primary tag (`^[a-z]{2,3}$`), today `en` and `af` |

- `app_user.locale` and `invite.locale` are foreign keys to it (each with a
  covering index), replacing the `CHECK (locale IN ('en', 'af'))` of 050 and
  034 (issue #58).
- The list itself lives in one place, the engine's language table
  (`packages/engine/src/languages.ts`, `LANGUAGES`). The migration runner
  (`backend/scripts/migrate.ts`, `syncLanguages`) inserts every code the
  table lacks after each run, locally and in the migrate Lambda, so adding a
  language needs no migration. It never deletes: a language taken off the
  list stays while stored locales may name it (remove it, after moving those
  rows, by hand as the owner).
- Reference data, nothing personal: RLS on with one read policy
  (`USING (true)`), `GRANT SELECT` to `water_app` and nothing else; only the
  owner writes it (`catalogue.db.test.ts` `READ_ONLY`).
- Proven with a stand-in language in the tests only
  (`src/auth/testLanguage.db.test.ts`, `src/db/language.db.test.ts`); the
  stand-in rows are removed afterwards.

### Jobs (016_jobs.sql)

The background job queue's source of truth ([architecture.md § Background work](./architecture.md#background-work)).

| Column | Holds |
| --- | --- |
| `project_id`, `kind` | The project, and one of `feed_fetch`, `feed_ingest`, `rerun`, `alert_eval`, `report_render` (every step-2 kind, so later work packages add a handler, not a CHECK change), and `yield` (040_yield, WP-3.6), with later kinds each added by its migration's CHECK (the list: `jobs/registry.ts` `JOB_KINDS`; the newest, `scenario_run`, 293_scenario_run_job: the run of an issued licence's terms in force when they differ from the ops applied for, queued by `…/decide` and `…/appeals` with `payload { scenarioId }` and the dedupe key `scenario_run:<scenarioId>`, [scenarios.md § Applications](./scenarios.md#applications-wp-33)); and `assessment_yield`, 297_assessment_yield_jobs: one dam's firm yield on one run of a cumulative assessment, `payload { assessmentId, yieldId }`, queued by the `assessment` job, [§ Assessments](#assessments-145_assessmentsql)). Every kind has a handler since WP-2.13 added `alert_eval` ([§ Alerts](#alerts-051_alertssql)) |
| `payload` | A JSON object, ≤ 256 KB (fits an SQS message). Validated by the kind's handler when it runs, as untrusted input |
| `dedupe_key` | Optional. At most one pending (`queued` or `failed`) job per `(project_id, dedupe_key)`: the partial unique index `job_dedupe_idx`. A pending job also waits while one with its key is `running`; a running one that fails while a newer one with its key is pending is `dead` at once (the newer one does the work; `jobs/runner.ts` `recordFailure`). A second enqueue gets the pending job back, so the key must name only jobs the enqueuer can read: a kind a contributor can queue (`yield`, `applicant_pack_render`) keys every pending job per user, which `jobs/contributorKinds.ts` lists and `jobs/contributorKinds.db.test.ts` holds to the insert policies; a collision with a job the caller can't read is `409 job_collision` (`JobCollisionError`, issue #386) |
| `status`, `run_after`, `attempts`, `max_attempts` | `queued` → `running` → `done`; or `failed` (retry at `run_after` = failure + `2^attempts` minutes) → … → `dead`. `max_attempts` 1–10, default 5 |
| `locked_until`, `lease_token` | A running job's lease and its fencing token (set together, only while `running`) |
| `last_error` | ≤ 500 characters, written by the worker (`jobs/errors.ts`), never raw database text |
| `acting_user_id` | The member who queued it (stamped by the insert trigger): an editor, or any viewer for `report_render` (`023_reports.sql`). The job runs as this user under RLS |
| `created_at`, `started_at`, `finished_at` | `finished_at` is set exactly when `done` or `dead` |
| `progress` | 0–100 while a running job reports it (040_yield), else NULL. Written only by `app_job_progress`; cleared by the enqueue trigger and when a worker claims the job (`job_progress_reset`); a finished job keeps its last value |
| `cancel_requested_at` | When someone cancelled the job while it ran (040_yield, `app_cancel_job`); NULL otherwise. Cleared by the enqueue trigger. A flagged job is never retried or handed back (394): it is dead as `cancelled` |
| `dead_reason` | Why a `dead` job died (394_job_dead_reason, issue #904): `cancelled` (someone cancelled it), `superseded` (a newer job with its dedupe key does the work) or `failed` (a dead letter: the production alarm and the `job_dead` alert count only these). NULL unless `dead` (a CHECK). Set by every function that kills a job; the `job_settle_dead_reason` trigger clears it on a live job (so an enqueue can't forge one) and records `failed` for a death written without one. Jobs dead before 394 got theirs from their `last_error` text ('cancelled', the "… (a newer job with the same key is queued)" suffix) |

- **Enqueue** is a plain INSERT as the signed-in editor. The `job_enqueue`
  trigger stamps the acting user and resets every lifecycle column (a forged
  `status: 'done'` becomes `queued`), clamps `run_after` to now at the
  earliest and refuses more than 7 days out. A statement trigger NOTIFYs
  `job_queued` at commit, which wakes the local worker.
- **Everything else** goes through `SECURITY DEFINER` functions executable by
  `water_app` only (revoked from `PUBLIC`), documented next to
  `app_accept_invites` as helpers that act across projects:
  - `app_claim_jobs(limit, lease, projects DEFAULT NULL)`: due `queued`/`failed` jobs and `running`
    jobs whose lease ran out, `FOR UPDATE SKIP LOCKED`, skipping a job whose
    dedupe key has one running; sets `running`, bumps `attempts`, draws a new
    `lease_token`. Returns routing columns only (id, project, kind, acting
    user, lease, attempts), never the payload. A lease that ran out with no
    attempts left becomes `dead` instead (`failed`), and so does one someone
    cancelled (`cancelled`, 394) rather than running again only to stop. With `projects` (123), only those
    projects' jobs are claimed or marked dead: the e2e suite's tick, so
    parallel tests never run each other's jobs. Production passes none.
  - `app_reap_expired_jobs(projects DEFAULT NULL)` (421): the claim's kill
    of a lease that ran out with no attempts left (`failed`) or a cancel
    pending (`cancelled`), returning each job it killed (id, project, kind,
    attempts, reason). The tick calls it in the claim's transaction just
    before `app_claim_jobs` (one `now()`), and logs each death as it logs a
    job that died running: a failure logs `job_dead` (the alarm) and queues
    the owners' job_dead check. The worker's context only.
  - `app_finish_job_outcome(id, lease, ok, error, retry, dead_reason)` (394)
    → `(status, dead_reason)`: only with the current lease (a stale worker
    gets `NULL`s and rolls back); `done`, `failed` with backoff, or `dead`
    with the caller's reason (`cancelled`, `superseded`, or `failed` by
    default; anything else is `invalid_parameter_value`). A failure that would
    retry on a job someone cancelled is `dead` as `cancelled` instead, its
    error 'cancelled'; one with no retry keeps the caller's reason, so a real
    error stays a dead letter. The runner calls this.
  - `app_finish_job(id, lease, ok, error, retry)` (016, latest 394): the
    same, returning only the status, the reason inferred from the error text
    (kept for a backend from before 394).
  - `app_release_job(id, lease, delay)` (191, latest 394): a `JobRelease`
    hands the job back to `queued` with its attempt given back; a job someone
    cancelled is `dead` as `cancelled` instead, and the function returns `dead`.
  - `app_purge_jobs(age)`: deletes `done`/`dead` jobs finished longer ago
    than `age` (at least a day; the tick passes 30 days). Every key to `job`
    is ON DELETE SET NULL, so the rows that named a purged job stay with
    `job_id` cleared; a table whose UPDATE trigger guards its outcome lets
    that update through ([§ The job purge clears links](#the-job-purge-clears-links-148_job_purge_clears_linkssql)).
  - `app_job_stats()`: counts and the oldest due job's age, for the
    production backlog alarm.
  - `app_next_job_due(projects)` (305): seconds until the soonest queued
    (or failed, waiting to retry) job that isn't due yet comes due, or NULL;
    never a due one (the claim may be skipping it while its key's job runs).
    Scoped like the claim. The worker's context only (`alert_worker_context`):
    a signed-in session gets `insufficient_privilege`. The tick waits for that
    job when it is soon (`jobs/runner.ts` `waitDueMs`).
  - `app_job_progress(id, lease, pct)` (040): sets `progress` on a running
    job, only with the current lease; returns false for anyone else, or once
    the job was cancelled, which tells the handler to stop.
  - `app_cancel_job_outcome(id)` (285) → `(status, changed)`: as the
    session's user, the one who queued it or an editor of its project, and
    for `yield`, `delineate` (191), `future_yield` and `climate_factors` (284)
    jobs only: a `queued` or `failed` job becomes `dead` with `last_error =
    'cancelled'` and `dead_reason = 'cancelled'` (394); a `running` one not flagged yet gets `cancel_requested_at`.
    `status` is the job's status afterwards (NULL for a job that isn't the
    caller's to cancel); `changed` is whether this call did either, so a
    second cancel, of a job already dead or flagged, answers false. The cancel
    routes answer `cancelled` from it.
  - `app_cancel_job(id)` (040, latest 285): the same, returning only the
    status (a wrapper over `app_cancel_job_outcome`, kept for the delineation
    callers).
  - `app_enqueue_rerun(project, cause)` (042_auto_rerun.sql): the
    debounced automatic re-run behind the new-data hook
    ([architecture.md § Automatic runs](./architecture.md#automatic-runs)).
    Nothing unless `settings.autoRun.enabled` (it reads the setting itself,
    defaults as `runs/autoRun.ts` `resolveAutoRun`); otherwise it pushes the
    project's pending auto re-run (`dedupe_key = 'rerun'`, `payload.trigger =
    'auto'`) to `LEAST(now() + debounce, created_at + 2 h)`, leaves a pending
    manual or failed re-run alone, or inserts a new one due `now() +
    debounce`. `cause` is `series`, `feed` or `ingest`, kept in the payload.
    The caller must be someone `app_rerun_acting_user(project)` answers for,
    else `42501`. Returns the pending job's id, due time and whether it
    created it; serialised per project by an advisory lock.
  - `app_rerun_acting_user(project)` (plain `SQL`, pinned `search_path`):
    who a re-run queued now runs as: the signed-in user when an editor; for
    a live key of the project ([§ API keys](#api-keys-039_api_keyssql)) the
    key's creator, `api_key.created_by`; else `NULL`. A live key whose
    creator's account was deleted (`created_by` NULL) is the one `NULL` that
    doesn't refuse: `app_enqueue_rerun` skips the re-run (no job, no row), so
    the ingest still commits.
- **`job_enqueue`** (replaced in 042 from 040's definition, itself 016's plus the progress and cancel resets): as before, a
  signed-in enqueuer is stamped as the acting user and a plain insert with no
  user is refused; the one new case is a `SECURITY DEFINER` function with no
  signed-in user (`current_user` ≠ `session_user`), which may name the acting
  user itself: `app_enqueue_rerun` for an API key.
- Cascades: a job goes with its project or its acting user's account.
- Indexes: `(status, run_after)` for the claim; `(project_id, created_at)`,
  `acting_user_id` (covering the foreign keys); the dedupe index; and
  `finished_at` (partial) for the purge.

### Yield results (040_yield.sql)

A dam's firm yield or storage–yield curve (roadmap WP-3.6, [model.md §2.13](./model.md#213-firm-yield-and-storageyield-engine--0340-roadmap-wp-36)),
written by a `yield` job ([architecture.md § Background work](./architecture.md#background-work)).
No job table of its own: `job` holds status, progress and errors.

| Column | Holds |
| --- | --- |
| `project_id` | The project |
| `run_id`, `scenario_id` | What it was computed on: exactly one (CHECK). `ON DELETE CASCADE` from either: a result goes with its run or scenario |
| `node_id` | The dam node as the run's or scenario's input names it. No foreign key: a scenario can add nodes, and a run can name nodes deleted since |
| `job_id` | The job that computed it (`ON DELETE SET NULL` when the 30-day purge deletes the job) |
| `kind` | `firm` or `curve` |
| `params` | The request's parameters with their defaults: `pattern`, `assurance`, `tolerance`, `points`, and when given `patternNodeId` (another unit's demand shape) and `maxCapacityM3` (a curve's largest capacity; engine ≥ 1.117.0), with `patternNodeName`, that unit's name when the job ran, which the job adds (≤ 4 KB) |
| `points` | `{ point }` for `firm`, `{ baseCapacityM3, assurance, points, monotone }` for `curve`, engine `YieldPoint`s (≤ 64 KB) |
| `engine_version`, `created_by`, `created_at` | `created_by` and `created_at` are stamped by the insert trigger |
| `allocation_mode` | The `settings.allocationMode` of the input the yield ran on (`none`, `cap`, `fullAllocation`; 221, #523 G1c), written by the job. A viewer kept from the volumes gets a `cap` or `fullAllocation` result without its points; NULL = a result from before 221, judged on a run by the run's own mode and withheld on a scenario (`yield/store.ts` `yieldsOnCapOrFull`) |
| `ops_sha256` | On a scenario, its `ops_sha256` when the job ran (320; CHECK 64 hex), so the Yield panel flags a result worked out before the scenario's latest changes. NULL on a run (its input never changes) and for a scenario's result from before 320 |
| `base_run_id` | On a scenario, its `base_run_id` when the job ran (367; no foreign key, a record that outlives the run; CHECK only with `scenario_id`), so the Yield panel flags a result worked out on another base run: a rebase keeps the ops and their `ops_sha256`. NULL on a run and for a scenario's result from before 367 |

- **RLS**: SELECT for viewers (farmers read nothing: listed in the catalogue
  guard's `FARMERS_NEVER_READ`), INSERT and DELETE for editors. No UPDATE
  (grant or policy): a result is written once; the job trims to the newest
  5 per run or scenario and dam. `water_app` has SELECT, INSERT, DELETE.
- **`yield_result_guard`** (INSERT, `SECURITY DEFINER`): the run, the
  scenario and the job belong to the row's project, and the job is a `yield`
  job; stamps the author.
- **Indexes**: `(run_id, created_at DESC)` and `(scenario_id, created_at
  DESC)` (partial; they serve the list and cover those keys), `project_id`,
  `job_id`, `created_by`.
- **Contributors** (`096_contributor_yield`, WP-3.3): an applicant inserts,
  reads and deletes only the results they computed themselves
  (`created_by`), on an application they own, for a dam of it they may see
  (`app_contributor_yield_target`: their farm links on it, or a node its own
  `node.add` ops add, or from `121_contributor_yield_insert` its `node.insert`
  ops, engine ≥ 1.35.0). An assessor's yield on the same application stays
  hidden from them. `job` gets the matching pair: a contributor queues a
  `yield` job as themselves for such a target (never on a saved run) and
  reads their own yield jobs. The API narrows the target further
  (`yield/store.ts` `yieldInputFor`: an added node that took a hidden node's
  id answers as an unknown one), and the job re-checks it as its acting user
  (`JobHandler.alsoRole`), so it dies once they lose the role or the dam
  (`yield/contributor.db.test.ts`).

### Climate factors (282_climate_factors.sql)

The Scenarios tab's future climate (issue #621 slice 5,
[scenarios.md § Future climate](./scenarios.md#future-climate-issue-621-slice-5-282_climate_factors)):
the catchment's monthly change factors per NEX-GDDP-CMIP6 model, SSP and
horizon, written by a `climate_factors` job as its acting editor. `job.kind`
accepts `climate_factors`.

| Column | |
| --- | --- |
| `project_id` | the project (cascade) |
| `job_id` | the job (`SET NULL` on the 30-day purge; must be a `climate_factors` job of the project, `climate_factors_guard`) |
| `method` | `delta-1` |
| `boundary_sha256` | SHA-256 (hex) of the catchment boundary's geometry as canonical JSON when the factors were read over it |
| `factors` | the engine's `FutureFactorTable` (≤ 512 KB) |
| `warnings` | the job's notes (a model's cells with no value left out), a JSON array |
| `created_by`, `created_at` | stamped by the guard (`SET NULL` when the account goes) |

Insert and delete only (the job keeps the newest 3 per project). RLS: a
viewer reads; an editor inserts and deletes. No contributor or farmer reads
any. Nothing else reads it: a `climate.delta` op made from it carries its own
factors.

### Future yield (280_future_yield.sql)

§ 8 of an application's evidence report (issue #621 slice 4,
[evidence-pack.md § Future yield](./evidence-pack.md#future-yield)), written
by a `future_yield` job as its acting editor. `job.kind` accepts
`future_yield`.

| Column | What |
| --- | --- |
| `project_id` | the project |
| `baseline_run_id`, `application_run_id` | the pair re-run (both `model_run`, cascade; never equal; both the row's project, `future_yield_guard`) |
| `node_id` | the applicant's dam as the application run's input names it (no foreign key, as `yield_result.node_id`) |
| `job_id` | the job (`SET NULL` on the 30-day purge; must be a `future_yield` job of the project) |
| `method` | `delta-1` |
| `result` | the engine's `FutureYieldResult` (factor table included), an object of at most 1 MB |
| `engine_version`, `created_by`, `created_at` | the engine that ran the pairs; the session's user and time (stamped by the guard) |
| `boundary_sha256` | SHA-256 (hex) of the catchment boundary's geometry as canonical JSON when the job read the factors over it, as `climate_factors.boundary_sha256` (390_future_yield_boundary, issue #889); null for rows written before 390. The API and the evidence report compare it with the boundary now (`future/store.ts futureYieldBoundary`) |

Insert and delete only (no `UPDATE` grant); the job keeps the newest 3 per
pair. RLS: viewers and above read; an applicant reads the rows of their own
application's runs (`app_future_yield_own_run`, SECURITY DEFINER); editors
insert and delete; farmers read none. Covering index on every foreign key.
280 also redefines `app_specialist_pack` (latest 188) to say whether a pack's
manifest has a § 8 result (its specialist's statement is then
`pack-signoff-2`).
Migration 284 (`284_cancel_future_jobs.sql`) lets `app_cancel_job` cancel
`future_yield` and `climate_factors` jobs (an editor, through the cancel
routes of [api.md § Future yield](./api.md#future-yield) and § Future
climate); a running `future_yield` or `climate_factors` job checks for a
cancel after each model it reads from the copy, and `future_yield` after the
historical pair and each case it runs, so a cancel stops it before the next
one and nothing is stored.
Migration 285 (`285_cancel_job_outcome.sql`) adds `app_cancel_job_outcome`,
which also says whether the call changed the job, and makes `app_cancel_job`
a wrapper over it (same signature and grants: expand only, so a backend still
calling it while the migration lands keeps working). The yield, future yield
and climate factors cancel routes answer `cancelled: false` for a job already
dead or already flagged.

Migration 394 (`394_job_dead_reason.sql`, issue #904) adds `job.dead_reason`
(backfilled for jobs already dead from their error text), the
`job_settle_dead_reason` trigger and `app_finish_job_outcome`, makes
`app_finish_job` a wrapper over it (expand only, as 285), and has
`app_release_job`, `app_claim_jobs` and `app_cancel_job_outcome` record the
reason, ending a running job someone cancelled instead of queueing it again.

### Automated calibrations (108_auto_calibration.sql, 290_auto_calibration_work.sql)

A run of the project's calibration rules, fitted by the server through a
chain of `auto_calibration` jobs, a case's fit over as many as it needs
(issue #153, [model.md §2.10j](./model.md),
[api.md § Automated calibration](./api.md#automated-calibration)). Written
`running` with everything its result depends on, fitted and completed once by
whoever it runs as, and applied at most once by an editor; the API keeps the
newest 20 per project (never an applied one).

`auto_calibration`:

| Column | Holds |
| --- | --- |
| `project_id`, `job_id` | The project; the job fitting the next piece (SET NULL when purged) |
| `trigger` | `manual` (an editor asked) or `new_data` (queued by new data, `after.onNewData`) |
| `status` | `running`, `complete` or `failed` (`error` says why: the data or settings, or the server's engine, changed between two jobs, or a fit took far more jobs than estimated) |
| `rules`, `rules_revision` | settings.calibrationRules as they stood, and their revision (fixed at insert) |
| `input_sha256` | SHA-256 of the model input the plan was made on; every job of the run refuses another |
| `plan` | The engine's `AutoCalibrationPlan`: the water years left out by rule and the cases in order (fixed at insert) |
| `cases` | The fitted cases (`AutoCase`, with their fit reports), appended as each is built, at most 8, never rewritten |
| `work` | Where the case under way stands between two of its jobs (290): its finished optimisations' outcomes (parameters, loss, model runs), the paused search's state (the engine's `DdsState`), its model runs done and in all, and the jobs it has taken; NULL between cases and once finished. Numbers only |
| `report`, `chosen` | On completion: the notes, each case's verdict (`eligible`, `reasons`) and the kept case's index (or null) |
| `created_by`, `created_at`, `completed_at`, `engine_version` | Stamped by the guard trigger |
| `applied_by`, `applied_at`, `applied_run_id`, `uncertainty_id` | Applying the kept fit: who, when, the run it made and the ensemble started on it; set once |

RLS: a viewer reads, an editor writes. The guard (`auto_calibration_update`)
lets only the user it runs as fit it (its `work` rewritten as it goes),
keeps the cases append-only, fixes a complete run (its `work` included) but
for its one application, and lets a foreign key clear a link
(an account going, the job purge, a run trimmed) and nothing else. water_app
may update only the outcome and application columns; `created_by`,
`applied_by` and `completed_at` are the trigger's.
`app_enqueue_auto_calibration(project)` (SECURITY DEFINER, as
`app_enqueue_rerun`) queues one pending run of the rules per project when new
data arrives and `calibrationRules.after.onNewData` asks for it.

### Scenario sweeps (062_scenario_sweeps.sql)

A base run × named op sets, run as one `sweep` job (issue #53 R2,
[scenarios.md § Sweeps](./scenarios.md#sweeps), [api.md § Sweeps](./api.md#sweeps)).
The uncertainty ensemble's pattern (014): the row is written at the start
with everything the result depends on, then completed once by whoever
started it and never changed after. Unlike an ensemble a sweep is not
evidence, so an editor may delete one; the API keeps the newest 20 per
project. `job` holds status, progress and errors.

`scenario_sweep`:

| Column | Holds |
| --- | --- |
| `project_id` | The project |
| `base_run_id` | The saved run the members' ops apply to (its stored input). `ON DELETE CASCADE`: a sweep goes with its base run. Never a scenario run or a forecast run (the guard) |
| `job_id` | The `sweep` job computing it (`ON DELETE SET NULL` when the 30-day purge deletes the job) |
| `name` | 1–200 characters |
| `status` | `pending` (written; the job hasn't finished it) or `complete` |
| `engine_version`, `completed_at` | Set on completion (CHECK: both exactly when `complete`) |
| `created_by`, `created_at` | Stamped by the insert trigger. `created_by` is `ON DELETE SET NULL`: a sweep is derived from its base run, which is the evidence |

`scenario_sweep_member`:

| Column | Holds |
| --- | --- |
| `sweep_id`, `project_id` | Its sweep (`ON DELETE CASCADE`) and project |
| `position` | 0–11: at most 12 members (`SWEEP_MEMBERS_MAX`). `UNIQUE (sweep_id, position)` |
| `name` | 1–100 characters, unique within the sweep ignoring case (`UNIQUE (sweep_id, lower(name))`) |
| `ops`, `ops_sha256` | The op set as the API validated it (≤ 256 KB) and its RFC 8785 SHA-256, as `scenario.ops` / `ops_sha256` |
| `status` | `pending`, `done`, `problems` (its ops don't apply to the base run) or `failed` (the engine refused the input) |
| `problems` | A JSON list of lines (≤ 64 KB), non-empty for `problems` and `failed`, `[]` otherwise |
| `summary` | The engine's `RunSummary`, the shape `model_run.summary` stores; exactly when `done` |
| `series` | The catchment-level daily `RunSeries[]` (`nodeId` null) for `natural_flow`, `simulated_outflow`, `ewr`, `ewr_shortfall` (`SWEEP_SERIES_KEYS`, what R4 and R5 read), a missing value as null; exactly when `done` (with `summary`) |
| `start_date`, `end_date`, `finished_at` | The run's window (when `done`), and when its outcome was stored |

- **RLS**: SELECT for viewers on both (farmers and contributors read
  nothing, as for `model_run`), INSERT and DELETE for editors, UPDATE for
  editors on `pending` rows only. `water_app` may UPDATE only the outcome
  columns (`status`, `engine_version`, `completed_at`; and `status`,
  `problems`, `summary`, `series`, `start_date`, `end_date`, `finished_at`): the base
  run, job, name and members' ops are fixed at insert (the catalogue
  guard's `COLUMN_ONLY_UPDATE`).
- **`scenario_sweep_guard`** (INSERT, `SECURITY DEFINER`): the base run is
  the row's project's and an ordinary run (not a scenario's, not a
  forecast), the job is a `sweep` job of the project; stamps the author and
  time, forces `pending`.
- **`scenario_sweep_complete`** (UPDATE): only a `pending` sweep, only to
  `complete`, only by its author, and only once no member is `pending`;
  stamps `completed_at`.
- **`scenario_sweep_member_guard`** (INSERT, `SECURITY DEFINER`): its sweep
  is the row's project's and still `pending`; forces `pending` with no
  outcome. **`scenario_sweep_member_outcome`** (UPDATE, `SECURITY DEFINER`):
  a `pending` member gets one outcome, written by the sweep's author (the
  job runs as them); stamps `finished_at`.
- **Indexes**: `(project_id, created_at DESC)` (the list, and the project
  key), `base_run_id`, `job_id`, `created_by`; on members the unique
  `(sweep_id, position)` and `(sweep_id, lower(name))`, and `project_id`.

### Assessments (145_assessment.sql)

Cumulative impact (roadmap WP-3.11, [scenarios.md § Cumulative
impact](./scenarios.md#cumulative-impact-wp-311), [api.md §
Assessments](./api.md#assessments)): several scenarios on one base run,
each alone and all together, run as one `assessment` job. The sweep's
pattern: written at the start with everything the result depends on, then
completed once by whoever asked and never changed after. Derived, not
evidence: an editor may delete one; the API keeps the newest 20 per project.

`assessment`:

| Column | Holds |
| --- | --- |
| `project_id` | The project |
| `base_run_id` | The run every member's scenario is based on. `ON DELETE CASCADE`. Never a scenario or forecast run (`assessment_guard`) |
| `background_run_id` | Optional (295, WP-3.10): the background at full allocation the members are also assessed on, a separate table beside the baseline's (`report.background`), never the baseline. A scenario run of this project on `base_run_id` whose stored `settings.allocationMode` is `fullAllocation` (`assessment_background_guard`, BEFORE INSERT; the API also refuses any change but the mode and registered volumes). Fixed at insert (no `UPDATE` grant). `ON DELETE CASCADE`, as `base_run_id`: an assessment never loses the background it was asked for. Covered by `assessment_background_run_idx` |
| `job_id` | The `assessment` job (`ON DELETE SET NULL` when the 30-day purge deletes it) |
| `name` | 1–200 characters |
| `status` | `pending`, `complete`, `refused` (the scenarios no longer combine, or one doesn't apply alone) or `failed` (the engine refused an input, the engine changed while its yields were out, or a firm-yield job stopped without its yield: 297) |
| `problems` | Why it was refused or failed (non-empty exactly then) |
| `report`, `combined_summary`, `start_date`, `end_date` | The engine's `CumulativeReport` (with `background`, the background's own table, when `background_run_id` is set: 295), and the combined run's summary and window, when `complete` |
| `engine_version`, `completed_at` | Set when it leaves `pending` |
| `created_by`, `created_at` | Stamped by the insert trigger; `created_by` is `ON DELETE SET NULL` |
| `gathering` | 297: the report waiting for its dams' firm yields (the dam rows' yields empty), the combined summary and window, the dams, the members' positions, the engine and the warning naming dams past the cap, written once by the `assessment` job (as whoever asked) while `pending` and cleared as it leaves `pending` (`assessment_gathering_guard`, BEFORE INSERT forces it NULL; CHECK: only while `pending`). Never served by the API |

`assessment_member`:

| Column | Holds |
| --- | --- |
| `assessment_id`, `project_id` | Its assessment (`ON DELETE CASCADE`) and project |
| `scenario_id` | The scenario it was copied from (`ON DELETE SET NULL`: a team scenario can be deleted; the copy stays). `UNIQUE (scenario_id, assessment_id)` |
| `position` | 0–7: at most 8 (`ASSESSMENT_SCENARIOS_MAX`). `UNIQUE (assessment_id, position)` |
| `name`, `origin`, `ops`, `ops_sha256`, `owned_node_ids` | **Copied from the scenario** by `assessment_member_guard` (SECURITY INVOKER: RLS hides a draft application, so it can't be named), which also checks it is this project's, on the assessment's base run, and a team scenario or a submitted or decided application. The job runs these, never the live scenario |
| `status`, `problems`, `summary`, `start_date`, `end_date`, `finished_at` | Its run alone: `pending`, then `done` (`summary` its `RunSummary`), `problems` or `failed`, once |

- **RLS: editors only, read and write.** Contributors never (an assessment
  reveals other applications), and viewers neither (it names submitted
  applications, which a viewer reads only once decided).
- **Grants:** `SELECT, INSERT, DELETE`, and `UPDATE` of the outcome columns
  only. The completion triggers (`assessment_complete`,
  `assessment_member_outcome`) fire only on those columns, so the foreign
  keys' own `SET NULL`s (the job purge, an account deletion, a team scenario
  deleted) pass, and water_app can't write those columns.
- `job.kind` accepts `assessment`.

`assessment_yield` (297_assessment_yield_jobs): one firm-yield search of an
assessment, a dam the applications touch on one of its runs, each worked
out by its own `assessment_yield` job and gathered into the report by the
last one back (`assessments/yields.ts`). A dam a run lacks has no row (its
cell is `null`).

| Column | Holds |
| --- | --- |
| `assessment_id`, `project_id` | Its assessment (`ON DELETE CASCADE`) and project |
| `job_id` | Its `assessment_yield` job (`ON DELETE SET NULL` when the 30-day purge deletes it; a still-pending row without one reads as stopped). `UNIQUE` |
| `run`, `member_position` | `baseline`, `single` (with the member's position, 0–7) or `combined` |
| `dam_position`, `node_id`, `dam_name` | The dam's place in `report.dams.nodeIds` (0–159: at most the engine's `CUMULATIVE_YIELD_SEARCHES_MAX`), its unit and name. `UNIQUE (assessment_id, run, member_position, dam_position) NULLS NOT DISTINCT` |
| `run_label` | How warnings and problems name the run (`The baseline`, `"<name>" alone`, `All together`) |
| `status`, `yield_m3_year`, `warning`, `finished_at` | `pending`, then `done` once: the firm yield (m³/year), or null with the search's warning |

- `assessment_yield_guard` (BEFORE INSERT): the assessment is this
  project's, `pending` and the inserter's own (`created_by`); a `single`
  names one of its members; the job is an `assessment_yield` job of the
  project whose payload names this row and assessment; it starts `pending`.
  `assessment_yield_outcome`: `pending` → `done` once, by whoever asked,
  only on the outcome columns (so the purge's `SET NULL` passes).
- **RLS: editors only**, as the assessment. Grants: `SELECT, INSERT`,
  `UPDATE` of the outcome columns; **no DELETE** (policy or grant): a row
  goes only with its assessment, by the cascade, so no editor can drop a
  pending yield of another's gathering. As a second line, the gather fails
  the assessment when it finds fewer rows than it queued
  (`gathering.expectedYields`). No farmer reads it; no personal data.
- `job.kind` accepts `assessment_yield`.
- **301_assessment_yield_stopped:** `app_fail_stopped_assessments()`
  (`SECURITY DEFINER`, the worker only: `alert_worker_context`, no user or
  API key; `EXECUTE` revoked from `PUBLIC`, granted to water_app, which the
  tick runs as) fails every pending assessment that is gathering and has a
  stopped yield (a pending row whose job is dead, done without storing it,
  or purged), its `problems` the lines of `assessment_stopped_yields(id)`
  (owner only; the same lines as the backend's `stoppedYieldsSql`) and its
  `gathering` cleared. The tick calls it after its jobs.
  `assessment_complete` (from 145) and `assessment_gathering_guard` (from
  297) take one exception to "only whoever asked"
  (`assessment_fails_on_stopped_yields`, never NULL): an update that fails,
  never completes, a pending gathering assessment whose problems are exactly
  those lines, with its gathering's engine, no report and its gathering
  cleared.

### Seasonal outlooks (063_seasonal_outlook.sql)

A base run × a season × demand levels over the record's analogue years,
run as one `outlook` job (issue #53 R5,
[model.md §2.15](./model.md#215-seasonal-outlook-an-esp-ensemble-from-a-decision-date-issue-53-r5-engine-core),
[api.md § Seasonal outlooks](./api.md#seasonal-outlooks)). The sweep's
pattern (062): the row is written at the start with everything the result
depends on, completed once by whoever asked, never changed after; the API
keeps the newest 20 per project. Its own tables, not a sweep mode: an
outlook member is one level in one year measured over the season (the
engine's `OutlookMember`), not a whole-record run with its summary and
series, and there are years × levels of them (up to 240), not 12.

`seasonal_outlook`:

| Column | Holds |
| --- | --- |
| `project_id` | The project |
| `base_run_id` | The saved run whose state on the decision date every member starts from and whose record gives the analogue years. `ON DELETE CASCADE`. Never a scenario or forecast run (the guard) |
| `job_id` | The `outlook` job (`ON DELETE SET NULL` when the 30-day purge deletes it) |
| `name` | 1–200 characters |
| `decision_date`, `season_end` | The season: its first day and last (inclusive), at most 366 days (CHECK) |
| `planning_share` | (0, 1], or NULL = the engine's `DEFAULT_PLANNING_SHARE` (0.8, O6, confirmed by the client, issue #90) |
| `levels` | `[{ id, label, ops }]`, 1–6, ops `demand.scale` only (the API checks), ≤ 256 KB |
| `analogue_years` | The water years asked for, or NULL = every one the record holds |
| `status` | `pending` or `complete` |
| `result`, `engine_version`, `completed_at` | Set on completion (CHECK: all three exactly when `complete`). `result` is the engine's `SeasonalOutlook` with the backend's `excluded` (plus `overLimit`, `memberFailed`) and `failures`, ≤ 8 MB |
| `review_date` | The season's review date for the review triggers (migration 106, issue #53 R6): after `decision_date`, on or before `season_end` (CHECK), or NULL = no trigger table. Fixed at insert |
| `triggers` | Set on completion when there is a review date (CHECK: then never NULL on a complete outlook; NULL without a review date): the backend's `StoredTriggers` (the engine's `ReviewTriggers` table without each band's whole outlook, or why it couldn't be drawn), ≤ 8 MB |
| `method` | How the analogue years are used (migrations 267 and 275, issue #620): `esp` (the default, every existing row) every year alike, `climateState`, which adds `result.climate`: the same members summarised on the years nearest this season's ENSO and SAM state ([model.md §2.15c](./model.md#215c-past-seasons-like-this-one-the-climate-state-analogues-issue-620)), with the selection and the data mirror's manifest entry of each index it read, or `c3s` (migration 275), which adds `result.forecast`: the chance of each restriction level from the C3S seasonal forecasts ([model.md §2.15d](./model.md#215d-the-forecast-conditioned-outlook-the-chance-of-each-restriction-level-issue-620-engine-11060)). CHECK on the three values; fixed at insert (no UPDATE grant names it) |
| `created_by`, `created_at` | Stamped by the insert trigger; `created_by` `ON DELETE SET NULL` (derived, like a sweep) |

`seasonal_outlook_member`:

| Column | Holds |
| --- | --- |
| `outlook_id`, `project_id` | Its outlook (`ON DELETE CASCADE`) and project |
| `level_position`, `water_year` | Which level (0–5) and which analogue year. `UNIQUE (outlook_id, level_position, water_year)` |
| `status` | `done` (`member` holds the engine's `OutlookMember`: season-end storage, demand and supply, days below the EWR, Reserve months) or `failed` (`problems` holds the engine's refusal) |
| `member`, `problems` | ≤ 64 KB each; `member` exactly when `done`, `problems` non-empty when `failed` |
| `created_at` | Stamped by the trigger |

- **RLS**: SELECT for viewers on both (farmers and contributors read
  nothing: what farmers see is the publication below), INSERT and DELETE
  for editors, UPDATE of the outlook for editors on `pending` rows only.
  `water_app` may UPDATE only the outlook's outcome columns (`status`,
  `result`, `triggers`, `engine_version`, `completed_at`) and **never** a member: a
  member is inserted once, complete (the catalogue guard's
  `COLUMN_ONLY_UPDATE` and `NO_UPDATE`).
- **`seasonal_outlook_guard`** (INSERT, `SECURITY DEFINER`, latest
  definition 106): the base run is the row's project's and an ordinary
  run, the job an `outlook` job of the project; stamps the author and time,
  forces `pending` with no result and no triggers.
- **`seasonal_outlook_complete`** (UPDATE): only a `pending` outlook, only
  to `complete`, only by its author; stamps `completed_at`.
- **`seasonal_outlook_member_guard`** (INSERT, `SECURITY DEFINER`): its
  outlook is the row's project's, still `pending`, and the writer is its
  author (the job runs as them); stamps `created_at`.
- **Indexes**: `(project_id, created_at DESC)`, `base_run_id`, `job_id`,
  `created_by`; on members the unique `(outlook_id, level_position,
  water_year)` and `project_id`.

### Outlook publications (106_outlook_triggers_publication.sql)

One level of a complete seasonal outlook, published to the project's
farmers (issue #53 R5, the farmer view E3; the client confirmed farmers see
the outlook, O5, issue #90; [api.md § Seasonal outlooks](./api.md#seasonal-outlooks)).
The run publication's pattern (022): a publication row and one row of
each farm's own figures, what the farm's farmers were shown.

`outlook_publication`:

| Column | Holds |
| --- | --- |
| `project_id` | The project |
| `outlook_id` | The outlook it came from, `ON DELETE SET NULL` (the API keeps 20 outlooks; the farms' rows keep what was shown) |
| `level_id`, `level_label` | The level the WUA chose; the label copied from the outlook by the guard |
| `decision_date`, `season_end`, `review_date`, `engine_version` | Copied from the outlook by the guard |
| `published_by`, `published_at` | Stamped by the guard; `published_by` `ON DELETE SET NULL` |
| `ended_at`, `ended_by` | Ended by a newer publication or withdrawn; NULL = current. `ended_by` `ON DELETE SET NULL` |

`outlook_publication_farm`: `publication_id` (`ON DELETE CASCADE`),
`project_id`, `node_id` (a farm, `ON DELETE CASCADE`), `view` (the engine's
`FarmOutlookProjection`, that farm's own figures only, ≤ 16 KB);
`PRIMARY KEY (publication_id, node_id)`.

- **One current per project**: a unique index on `project_id` where
  `ended_at IS NULL`. The API ends the current one before inserting the
  next. `outlook_publication_cap` (AFTER INSERT, `SECURITY DEFINER`) keeps
  the newest 12, never the current one.
- **RLS**: the publication is readable by every member, farmers included
  (`app_has_role(project_id, 'farmer')`); a farm's row by viewers or a
  farmer linked to that farm (`node_id IN app_farm_nodes(project_id)`);
  INSERT and the ending UPDATE for editors. `water_app` may UPDATE only
  `ended_at` and `ended_by`, never DELETE a publication, and never UPDATE
  or DELETE a farm's row (catalogue guard: `COLUMN_ONLY_UPDATE`,
  `NO_DELETE`, `APPEND_ONLY`).
- **`outlook_publication_guard`** (INSERT, `SECURITY DEFINER`): the outlook
  is the row's project's and complete, and the level one of its levels;
  copies the label, season, review date and engine; stamps who and when
  (an insert already ended is ended by its writer).
- **`outlook_publication_end`** (UPDATE): a current publication is ended
  once, stamped with who and when; after that it is fixed. An update that
  only clears `published_by`, `ended_by` or `outlook_id` (a foreign key's
  SET NULL) passes.
- **`outlook_publication_farm_guard`** (INSERT, `SECURITY DEFINER`): the
  publication is the row's project's and current, the node a farm of it.
- **Indexes**: the current one's unique index, `(project_id, published_at
  DESC)`, `outlook_id`, `published_by`, `ended_by`; on farms `node_id`,
  `project_id`.

### No negative month in A-pan or the pragmatic EWR (187_settings_nonneg_monthly.sql)

Engine 1.69.0 ([erratum ER-17](./engine-errata.md)): a negative monthly A-pan
made a dam gain water from evaporation. The API now refuses a negative month
in `settings.apanMm` and `settings.ewrPragmaticM3PerDay`, and the engine runs a
negative A-pan month as 0 ([model.md §2.2](./model.md)). The settings save bar
(Model settings and Calibration) saves the whole settings object, so a stored negative month would have made every
later settings save fail: 187 sets each negative month in those two rows to 0
(what the engine already runs) and leaves every other value, key and row as it
was. Stored runs keep the inputs they ran with. A project file that still
carries a negative month is refused on import, as the routes refuse it.

### The baseline compares registered volumes only (213_baseline_allocation_compare_only.sql)

Issue #507, the operator's principle (2026-10-10): licence data never drives
the baseline. A project's own `settings.allocationMode` stays `'none'`
(compare only); the engine's `'cap'` and `'fullAllocation'` are a scenario's
(`settings.set` on `allocationMode`, [scenarios.md](./scenarios.md)). PATCH
`/projects/:id` refuses another mode (400, [api.md](./api.md)), and settings
arriving any other way come in comparing only, with a note in the revision's
reason (`normaliseBaselineAllocationMode`, `projects/settings.ts`): a project
file on import, a copy of a project, and a restore of an older revision or of
an older run's inputs. 213 moves every stored project with another mode (any
string but `'none'`) to `'none'` and records the move on its History as a
`settings.allocation_mode_reset` audit event, `{ from, to }`, with no actor.
Stored runs and model revisions keep the mode they ran or were saved with
(records of the past); a capped run of before stays readable as one.

### The baseline keeps no water for the EWR (220_baseline_ewr_rules_scenario_only.sql)

Issue #523 B4, decided by the client's hydrologist and the operator
(2026-10-11, #90 R4, #507 § Principle): in the baseline the EWR is assessed
and reported, never applied. The rules that keep water for it run only in a
scenario ([scenarios.md § The EWR-keeping rules](./scenarios.md#the-ewr-keeping-rules-are-a-scenarios-issue-523-b4)):
`node.dam_release_rule = 'passInflow'` with `dam_release_m3_day` NULL (a
release up to the EWR), `node.hands_off_ewr`, `transfer.hands_off_ewr` and
`project.settings.droughtRestriction.ewrTrigger`. `PUT …/model` and `PATCH
/projects/:id` refuse them (400 `ewr_rule_scenario_only`,
[api.md](./api.md)); an import, a copy or a restore switches them off, with
a note in the revision's reason (`backend/src/projects/ewrRules.ts`); and the
input a baseline run reads drops them (`runs/execute.ts`). 220 switched off
every stored one (the release rule to `'none'`, `hands_off_ewr` false, the
`ewrTrigger` key removed; inert ones too) and records, per project, one
`model.ewr_rules_reset` audit event listing each with what it was, with no
actor, so the owner can rebuild it as a scenario. Set flows
(`hands_off_m3_day`, a pass-inflow release with amounts) stay. Stored runs
and model revisions keep the rules they ran or were saved with; restoring
one switches them off again.

### Legacy runoff settings removed (064_remove_legacy_runoff.sql)

Engine 1.0.0 removed the legacy b023 recession runoff model (issue #16,
[model.md §2.4](./model.md#24-natural-flow-from-rain-flow-data)). 064 changes
`project.settings` only, so the stored rows say what runs:

- `runoffModel` other than `'gr4j'` (that is, `'legacy'`) becomes `'gr4j'`;
- `calibration` loses the legacy model's keys (the engine's
  `RETIRED_CALIBRATION_KEYS`: `a`, `b`, `summerFactor`, `winterFactor`,
  `summerMonths`, `baseFlowInitial`, `baseResetRatio`, `winterTodayRainMm`,
  `winterNextDayRainMm`, `shiftPeakIndexLo`, `shiftPeakIndexHi`,
  `amplitudeM3Day`, `recessionDaysMax`, `recessionFactors`,
  `recessionCurveM3Day`), keeping `rainThresholdMm` and `catchmentAreaKm2`;
- a `fitRecord` of any model but GR4J is set to null.

The engine (`prepare.ts`) and the backend (`projects/settings.ts`
`mergeSettings`) do the same to any settings they read, so a run's snapshot
never names `'legacy'` for a GR4J run. Stored runs (`model_run.inputs`) and
scenario ops are left as they are: a run whose settings say `'legacy'`, or
name no runoff model, ran the legacy model and stays readable, badged and
never re-run, and a scenario op is hashed (`ops_sha256`), so an op on a
retired settings path stays stored and the engine refuses it with a reason
([scenarios.md](./scenarios.md)). No table, column, policy or grant changes.


### EWR split retired (265_retire_ewr_split.sql)

Engine 1.105.0 (issue #615) splits the EWR between the units one way only,
by each unit's natural MAR, under both flow generation methods
([model.md §2.5b](./model.md)), so `settings.ewrSplit` has nothing left to
choose. 265 removes the key from `project.settings` (data only: no table,
policy or grant). Stored runs keep the value they ran with (their summaries
say how their EWR was split, and the run comparison reads it); scenario ops
are left alone, as in 064, and the engine refuses a `settings.set` on it
with a reason to delete the change. The engine's and the API's
`mergeSettings` drop the key too (`RETIRED_SETTINGS_KEYS`), so a row the
migration hasn't reached reads the same.

### Flow-share methods retired (266_retire_flow_share_method.sql)

Engine 1.105.0 (issue #616) gives every unit one share, its natural MAR
share, which split the flow under Fragmentation (retired in 1.109.0, 286), the EWR, the land-cover
low-flow threshold and the priority users' demand
([model.md §2.5](./model.md)). b023's Area, Hi/Lo MAP and Specific methods
are gone, so `settings.flowShareMethod` and `settings.hiLoSplit` have
nothing left to choose, and the node columns `area_hi_km2`, `area_lo_km2`
and `flow_share_manual` nothing left to feed. 266 is the expand half of
expand/contract:

- It writes one `settings.flow_share_reset` History event (no actor) per
  project whose method was `hiLo` or `manual`, or that had any node with a
  High-MAP area, a Low-MAP area or a manual share, listing what it was:
  `{ method, hiLoSplit, units: [{ id, name, areaHiKm2, areaLoKm2,
  flowShareManual }] }` (`units` only the nodes with a value other than the
  column default). The operator decided (issue #619) that such a project
  moves to the natural MAR shares on its next run; the event keeps a record.
  A re-run writes none.
- It then strips `flowShareMethod` and `hiLoSplit` from `project.settings`.
  The engine's and the API's `mergeSettings` drop them too
  (`RETIRED_SETTINGS_KEYS`).
- The three node columns stayed. The backend from this release
  neither reads nor writes them (`model/store.ts`; new rows took the
  defaults 0, 0 and NULL), and the engine drops the fields from any input
  it reads (`upgradeLegacyModel`, `RETIRED_NODE_FIELDS`). The contract
  half, `366_drop_flow_share_columns.sql` (issue #836), drops them, once
  the release carrying 266 (backend@0.10.0) and every later one in
  production had stopped reading them: no policy, view, index or function
  names them, the row-type readers look columns up by name, and their
  CHECK constraints go with them.

Stored runs, model revisions and scenario ops keep the values in their
JSON, as records: an older run's summary keeps its recorded shares, the
run comparison reads its method, and the engine refuses a scenario op on a
retired path with a reason to delete the change
([scenarios.md](./scenarios.md)). Data only: no table, policy, function or
grant changes.

### Fragmentation retired (286_retire_fragmentation.sql)

Engine 1.109.0 (issue #658) makes Per unit the only flow generation method:
every land unit runs GR4J on its own rain ([model.md §2.4h](./model.md),
engine-audit.md FM2). `settings.unitRain`'s `catchment` mode
(Fragmentation, also what an absent or null setting meant) has nothing left
to choose. 286 is data only:

- It writes one `settings.flow_method_reset` History event (no actor) per
  project whose stored `unitRain` was not a `perUnit` object, with what it
  was: `{ unitRain: <the stored setting, or null when never set>, fitted:
  <whether the project had a fit record: settings.fitRecord or a
  calibration zone's> }`. A re-run writes none.
- It then sets `settings.unitRain` to `{ mode: 'perUnit' }`, merged over a
  stored object, so the gauge MAP and its source, the MAP period and the
  reference gauge stay. Each unit then takes the rule its records imply; a
  unit with nothing of its own runs on the catchment rain (rule 4) and Run
  readiness names it (a provisional call). The match is null-safe: a project
  with no `unitRain` key at all moves too.
- The fit record and each calibration zone's are left alone: the engine
  reads a fit from before 1.109.0 without a per-unit forcing as "Parameters
  not fitted for this method", which asks for a refit.

The engine runs absent, null and `catchment` as Per unit too
(`resolveUnitRain`), the API stores a `catchment` it is sent as `perUnit`
(`projects/settings.ts` `UnitRain`), and the run builder writes `{ mode:
'perUnit', … }` into each run's inputs (`runs/execute.ts`
`stationGaugeMap`). Stored runs and model revisions keep their settings as
records: an older run reads as Fragmentation in the run comparison. A
scenario can't set `unitRain`, and `team.settings` never held it. No table,
policy, function or grant changes. Tested by
`backend/src/db/migration-286.db.test.ts`.

### Outlook method (267_outlook_method.sql)

`seasonal_outlook.method` (issue #620): `esp` (the default, so every row
before it keeps its meaning) or `climateState`, which also stores the
climate-state analogues in `result.climate` ([Seasonal
outlooks](#seasonal-outlooks-063_seasonal_outlooksql), [model.md
§2.15c](./model.md#215c-past-seasons-like-this-one-the-climate-state-analogues-issue-620)).
A column with a CHECK on an existing table: no policy, index or trigger
changes. The guard (`seasonal_outlook_guard`, latest definition 106) reads
no column of it. `water_app` writes it through 063's table-wide INSERT and
no UPDATE grant names it, so a completed outlook's method can't change
under its result.

### Outlook method c3s (275_outlook_method_c3s.sql)

Widens 267's CHECK by `c3s` (issue #620 step 7): the outlook also stores the
chance of each drought restriction level from the C3S seasonal forecasts in
`result.forecast` ([api.md § Seasonal
outlooks](./api.md#seasonal-outlooks), [model.md
§2.15d](./model.md#215d-the-forecast-conditioned-outlook-the-chance-of-each-restriction-level-issue-620-engine-11060)).
The constraint is dropped by its exact name and added again with the three
values; every existing row is `esp` or `climateState`, so it validates
without a rewrite. No table, policy, grant, trigger, function or index
changes, and the method stays fixed at insert. The forecast members aren't
stored as `seasonal_outlook_member` rows (they run inside the one engine
call); a publication of a `c3s` outlook adds `forecast: { leads }` to each
farm's `outlook_publication_farm.view`, never a chance.

### Calibration locations (289_calibration_locations.sql)

Engine 1.110.0 calibrates at any gauge, none required (issue #659,
[model.md §2.10n](./model.md), engine-audit.md CZ2). Every gauge inside the
network with a record of its own and the outlet is a calibration location,
and none is special: a gauge's location is its row of
`settings.calibrationZones` (270's row shape, now allowed anywhere on the
network); the outlet's is the top-level calibration keys, ticked by the new
`settings.calibrateAtOutlet`. `settings.calibrationSiteNodeId` becomes the
optional headline pointer (null = auto), `settings.calibrationRest`
(`'nearest' | 'headline' | 'default'`) says what the units with no ticked
location downstream take, and `settings.unitParamsFrom` (`{ unit id:
location node id }`, or absent) gives a unit another location's parameters.
None of the three is in the engine's defaults: a new project is created with
`calibrateAtOutlet: true` and `calibrationRest: 'nearest'` (`projects/routes.ts`
`newProjectSettings`), and an absent key is read as before.

289 is the forward step for every object `settings` without a boolean
`calibrateAtOutlet`, the shape the engine's read-time conversion gives it
(`normalizeCalibrationLocations`), so runs and fits stay bit-identical:

- **The site at an inner gauge `G`:** the top-level window (an invalid day
  dropped, a reversed window the whole record), flow kind, exclusions,
  `{ suspect, zeroFlowMonths }` and GR4J X1–X4 (over the engine's defaults;
  null when out of range) become `G`'s ticked row, replacing a row `G` had,
  and the fit record moves into it (the top-level one becomes null). Every
  other ticked row at or below `G` is unticked (engines before left them
  out). `calibrateAtOutlet` false, `calibrationRest` `'headline'`, and `G`
  stays the headline. The top-level keys keep their values, the outlet
  record's settings. A regional-prior start (`settings.gr4jPrior`) whose
  target was the site's zone (`zoneNodeId` null) names `G`.
- **Otherwise** (the outlet, or a site that is gone or isn't an inner
  gauge): the pointer becomes null, `calibrateAtOutlet` is whether the
  project has an outlet record (a flow `time_series` with no
  `site_node_id`), and `calibrationRest` is `'headline'` with one, `'default'`
  without.
- Settings already in the new shape and non-object settings are untouched,
  so a re-run changes nothing.

Stored runs (`model_run.inputs`), model revisions and scenarios keep their
JSON: the engine converts a snapshot when it reads it, and the API does too
when it imports a document or restores a run or revision
(`projects/calibrationSite.ts` `locatedSettings`, with the project's outlet
record), and when it compares a run's inputs with today's.

289 also adds `run_fit_engine_version(inputs jsonb, summary jsonb)`
(IMMUTABLE, reads only its arguments): the engine of the fit a run's
headline parameters came from. When `summary.unitRain.zones` marks a gauge
the headline (engine 1.110.0), that gauge's row's
`fitRecord.engineVersion`; otherwise (the outlet's location, no gauge
location, every run before 1.110.0, whose site record is on the top level)
`settings.fitRecord.engineVersion`. `app_erratum_sweep` (153),
`app_verify_pack` (167) and `app_specialist_pack` (280) call it, redefined
from their latest definitions with only that expression changed (CREATE OR
REPLACE keeps their grants); the API's run list, sign-off and pack errata
read it the same way. No table, policy or grant change, so no RLS change.
Tested in `backend/src/db/migration-289.db.test.ts` (each case asserted equal
to the API's conversion on the same settings, network and records) and
`backend/src/model/examples.zones.test.ts` (every example catchment and the
Showcase run and fit the same in both shapes).

### A `fit` erratum at any location (313_fit_errata_every_location.sql)

Issue #670: 289 keyed a `fit` erratum on the headline location's fit alone,
though a run calibrated at several gauges takes each unit's parameters from
its own location's fit. 313 adds `run_fit_engine_versions(inputs jsonb,
summary jsonb) text[]` (IMMUTABLE, reads only its arguments): the engines of
every fit the run's parameters came from, distinct and sorted. For each group
in `summary.unitRain.zones`: a gauge's location (a string `nodeId`) its
`settings.calibrationZones` row's `fitRecord.engineVersion` (the first row for
that node), plus the top-level `settings.fitRecord` when the group had no
parameters of its own (`fitted: false`); the outlet's location and the units
on `settings.gr4j` (`nodeId` null) the top-level one. The top level too when
no group is the headline (no gauge location, or a run before engine 1.110.0),
so `run_fit_engine_version`'s value is always in the list. The engine's
`runFitEngineVersions` (`liability/errata.ts`) is the same rule, which the
frontend's validation statements use.

`app_erratum_sweep` keys a `fit` erratum on any element;
`app_verify_pack` and `app_specialist_pack` carry `fitEngineVersions` (a JSON
array) in place of `fitEngineVersion`, each redefined from 289 with only that
changed (CREATE OR REPLACE keeps the grants). The API's run list, sign-off
statements and packs' errata found since issue read the list the same way.
`run_fit_engine_version` stays for the run list's `fitEngineVersion`. No
table, policy or grant change, so no RLS change. Errata swept before 313
aren't swept again, and none needs to be: the only `fit` erratum (ER-6) was
fixed in 1.22.0, long before a fit at a non-headline location existed
(1.106.0). Tested in `backend/src/db/migration-313.db.test.ts` (every case
asserted equal to the engine's answer) and `backend/src/errata/notices.db.test.ts`.

### Calibration zones (270_calibration_sites.sql)

Engine 1.106.0 calibrates at several gauges, upstream units first (issue
#555, [model.md §2.10n](./model.md)): `settings.calibrationZones`, one row
per gauge (`{ nodeId, enabled, calibrationStart, calibrationEnd,
calibrationFlowKind, calibrationExclusions, qualityFlags, gr4j, fitRecord }`,
engine `calibrate/zones.ts`). The expand half of expand/contract, with
nothing to contract: the calibration site's own zone (the outlet's, or
*Scored at*'s gauge) keeps today's keys, which every reader still reads, so
today's single site and parameters are the new shape's one zone. The
migration writes `[]` into every project that has no list (a project that
has one keeps it); the engine reads `[]` as no zone, so no run changes.
Stored runs and model revisions keep their JSON; `team.settings` holds no
calibration settings. Data only: no table, policy or grant changes. Tested in
`backend/src/db/migration-270.db.test.ts`. Since engine 1.110.0 the rows are
calibration locations, and
[289](#calibration-locations-289_calibration_locationssql) moved an inner
calibration site into its row.

### Account deletion reaches every key (066_account_fk_clears.sql)

Deleting an account ([security.md § Personal information](./security.md#personal-information-popia))
does what `catalogue.db.test.ts` `APP_USER_ON_DELETE` says for every key
(`auth/personal-data.security.db.test.ts` sweeps it). 066 redefines four
functions and changes no table, policy or grant:

- `scenario_sweep_complete` and `seasonal_outlook_complete` pass an update
  that only clears `created_by` (the key's SET NULL; water_app has no UPDATE
  on the column), so an account that asked for a sweep or an outlook can be
  deleted;
- `alert_rule_check` lets `created_by` go to NULL once that account no longer
  exists, instead of putting the old creator back;
- `app_user_pseudonymise` removes the person from `report.email_to` (a
  `uuid[]` with no key) on reports someone else asked for.

### Erasure log (159_erasure_log.sql)

`erasure_log (id, kind, subject_id, erased_at)`: one row for every deleted
`app_user` (`account`), `project` and `team`, written by an `AFTER DELETE`
trigger on each (`erasure_log_record`, SECURITY DEFINER), so both
account-deletion paths (the operator's SQL and `DELETE /auth/me`) are
covered. It holds the internal id only, no foreign keys (the row outlives
what it names), RLS on with no policy and no grant to `water_app`:
only the schema owner reads it (`catalogue.db.test.ts` `OWNER_ONLY`). The
job tick deletes entries older than 40 days (`app_purge_erasure_log`,
`ERASURE_LOG_RETENTION_DAYS`; the function refuses under 36), above the
35-day maximum of `db_backup_retention_days`. Its one reader is the restore
runbook ([deployment.md § Restoring the database](./deployment.md#restoring-the-database),
step 6a), which reads it on the old instance and deletes each row again on
the restored one.

### Report PDF erasure (395_report_pdf_erasure.sql)

`report_pdf_erasure (id, project_id, report_id, queued_at, attempts)`: a
report row deleted while its PDF may still be stored (younger than 8 days:
its requester's account or its project deleted, by either path) is queued
here by an `AFTER DELETE` trigger on `report` (`report_pdf_erasure_record`,
SECURITY DEFINER); older rows are `app_purge_reports`' own. Ids only, the
object key derived in code (`reportKey`), no foreign keys, owner-only like
`erasure_log` (`OWNER_ONLY`). The job tick claims a batch
(`app_report_pdf_erasures`, fewest attempts first, `FOR UPDATE SKIP
LOCKED`), deletes each PDF from storage and settles it
(`app_report_pdf_erasures_settle`: removed entries go, failed ones count an
attempt); both functions refuse anything but the worker's context
(`reports/erasure.ts`, `reports/erasure.db.test.ts`; issue #903).

`app_report_pdf_orphaned(p_project, p_report)` (398_report_pdf_orphan.sql,
issue #911, SECURITY DEFINER, granted to `water_app`): whoever just stored a
report's PDF asks it, the inline render in its job's transaction and the
worker when the renderer Lambda's answer arrives (`acceptRenderResult`, from
the answer's `projectId`). When no report row of that id exists anywhere
(deleted while it rendered, perhaps after its erasure already ran) it queues
the ids here and answers true; the tick removes the object. When the row
exists it does nothing: its PDF is live, or a later deletion queues it
through the trigger. Definer so that RLS can't make a row the caller can't
see (a deleted requester's) read as gone. It answers only a signed-in caller
or the worker on the Lambda's answer, which marks its transaction
`app.worker_context = 'on'` (`reports/schedule.ts`); any other session with no
user (a public route, a pre-sign-in flow) and an API key's session are
refused. And only for a
project that exists or is in `erasure_log` (deleted mid-render). A unique
`(project_id, report_id)` keeps one entry per object key: a key already
queued is re-queued under a new id with its attempts reset, so a settle of
a claim in flight (by the old id) can't drop it.

### Reference loads (192_feature_names_reference_load.sql, 248_reference_load_provenance.sql)

`reference_load (kind, dataset, source_key, source_sha256, loaded_at)`,
keyed by `(kind, dataset)`: the reference-bucket object a production load
of a map dataset read (`land-cover`, `evaporation`, `rivers`, since
225 `gazetteer`, since 238 `map-grid`, since 261 `waterbodies`, the
DE Africa Waterbodies polygons, since 268 `soils` and since 269
`gr4j-donors`, the regional GR4J prior's soil grid and donors, and since
306 `quaternaries`, the DWS outlines with their WR2012 values in
`quaternary_reference`, and since 310 `quaternary-evaporation`, WR2012's
monthly S-pan and A-pan per quaternary in `quaternary_evaporation`) and the
SHA-256 it was checked against. Since 258 also `dws`: a production load of
one river gauge's DWS flow table into the gauge record store (below, DWS
gauge records), its `dataset` the operator's label for that file, written
in the transaction that writes its rows; those rows aren't a dataset that
is replaced, so nothing deletes the record but a reload under the same
label. 258's list names `waterbodies` too, and 261 keeps `dws`, so every
kind production allows is in the constraint
(`referenceLoad.db.test.ts` inserts a row of every kind production allows). Written in the same transaction as the
dataset by the replace functions (`replaceCroplandDataset`,
`replaceEvaporationDataset`, `replaceRivers`, `replacePlaces`,
`replaceRainMapDataset`, `replaceSoilDataset`, `replaceDonorDataset`,
`loadQuaternaries.ts` `replaceDataset`, through
`geo/referenceOrigin.ts`), and deleted by any other replace of that
dataset (a local `pnpm import:*`), so it never outlives the data it
describes. No foreign key: rivers have no dataset table. Owner-only like
`erasure_log` (RLS on, no policy, no grant; `catalogue.db.test.ts`
`OWNER_ONLY`): the migrate Lambda and the import scripts write it as the
schema owner, and the app reads it only through `app_reference_provenance()`
(248, below; [deployment.md § Reference datasets](./deployment.md#reference-datasets)).

**Provenance and the tile archives (248, issue #604 R3-D).** Seven nullable
columns, for any kind: `upstream_url` (https only), `upstream_version`,
`upstream_etag` and `upstream_last_modified` (what the operator's download
saw upstream), `licence` (from the code's table, `TILE_ARCHIVES`, never a
file), and `originals`, a JSON list of `{key, sha256, bytes}`, the original
downloads kept in the reference bucket under `originals/<dataset>/…`. Null
is unknown, never empty. A table load records two of them, and only when
its run gave them (`load-reference.yml`'s optional `originals` and
`upstream_version` inputs, checked in the workflow and again by
`parseLoadRequest`; `recordReferenceOrigin` writes them in the replace's
transaction): `upstream_version`, and `originals` as one `{prefix}` entry,
the folder under `originals/<kind>/` that keeps its downloads (a name
only: the migrate role can't read `originals/`). A run that also gives its
originals manifest (`originals_manifest` with `originals_manifest_sha256`:
the file `bin/upload-originals.sh` wrote to `reference/<kind>/`, format
`wm-table-originals/1`) stores the manifest's files instead, 1 to 50
`{key, sha256, bytes}` entries with each key under `originals/<kind>/`, the
shape a tile archive's row has. The load checks the manifest against the
approved SHA-256 and never reads the originals, so those hashes record what
the operator hashed at upload, not what is in the bucket now. So a table
row's `originals` is null, one `{prefix}`, or a list of files; a reader
tells them apart by the entry's keys.
Without any of these inputs both columns stay null, and its dataset row carries its source and
version as before ([deployment.md § Refreshing a
dataset](./deployment.md#refreshing-a-dataset)). The kind `tiles` records the archives
the tiles bucket serves, one row each, its dataset the archive's name
(`basemap`, `fonts`, `terrain`, `water`) and `source_key` its served key
(`tiles/terrain.pmtiles`, `tiles/fonts/` for the glyph ranges; a CHECK,
`reference_load_tiles_archive`, holds each name to its key); `source_sha256`
is our SHA-256 of the archive (of the glyph files' listing for the fonts).
`backend/scripts/tiles-upload.ts` writes it (`recordTileProvenance`, an
upsert that returns the record it replaced): locally into the dev database,
in production through `load-reference.yml`'s `tiles` kind. The table stays
owner-only; the app's one read is `app_reference_provenance()` (SECURITY
DEFINER, EXECUTE for `water_app` only), which returns the kind, dataset,
version, upstream date, licence and when it was recorded, never a key,
hash or ETag. The Map's dataset lines use it (`withProvenance`: the DEM
grid's, the delineation sheet's and the trace sheet's labels).

### The job purge clears links (148_job_purge_clears_links.sql)

The tick's `app_purge_jobs` deletes jobs finished more than 30 days ago,
and every key to `job` clears the row's `job_id` (SET NULL). Until 148,
`scenario_sweep_complete` and `seasonal_outlook_complete` refused that
update (a complete row is "completed once and never changed"; a pending one,
its job dead, is changed only by whoever asked, and the purge runs with no
user), so the purge's DELETE rolled back once any sweep's or outlook's job
was 30 days old, and from then on no job was cleaned up. 148 redefines both
from 066 and changes no table, policy or grant: an update that only clears
`created_by` or `job_id` (each unchanged or going to NULL, every other
column unchanged) passes; water_app holds UPDATE on neither column, so only
a key (or the schema owner) makes it, and any change to the outcome still
meets the guard. `auto_calibration_update` (108) already let a cleared
`job_id` through, and `assessment_complete` (145) fires only on its outcome
columns (`BEFORE UPDATE OF …`), so a cleared `job_id` never reaches it;
`report` and `yield_result` have no UPDATE trigger.
`catalogue.db.test.ts` `JOB_REFERENCES` lists every key to `job`, and each
table with an UPDATE trigger names the DB test that ages its job past 30
days and runs the purge.

### Data feeds (018_feeds.sql, 027_feed_schedule.sql, 029_feed_fetch.sql, 032_series_provenance.sql, 111_feed_daily_only.sql, 321_feed_source_station_api.sql, 358_feed_mark_keeps_progress.sql)

One scheduled feed per row ([architecture.md § Data feeds](./architecture.md#data-feeds)).

| Column | Holds |
| --- | --- |
| `project_id`, `source` | The project, and `chirps`, `chirps_gefs`, `dws`, `ecmwf_ens` (253), `agera5_et0` (260, issue #604 R5-E: daily reference ET from our copy into `evap_et0_mm`) or `station_api` (321, issue #784: a rainfall station's own web API into `rain_catchment_mm`; its key is in `data_feed_credential`, below) |
| `config` | JSON ≤ 8 KB, validated per source by `feeds/config.ts`: `{ cells: [{ lat, lon, weight }] }` or `{ bbox: { south, west, north, east }, skipNoData? }` (at most 100 cells in 25 rows) or `{ station }`, or for `station_api` `{ url, station?, auth, headers?, urlTimeFormat?, maxDaysPerRequest?, revisionDays?, format }` (a URL template, how the key is sent, and how to read the answer; never the key: [api.md § Data feeds](./api.md#data-feeds)), plus optional `startDate`, `staleAfterDays`, and for CHIRPS `product` (`sat`, the default, from 1998; `rnl` from 1981). Listed cells may carry the mark of where they came from, written only by its route: `boundary` (the catchment boundary, `fromBoundary.ts`) or `unit` (`{ nodeId, featureId, updatedAt, areaKm2, geomHash? }`: a land unit's parcel, its outline hash since followups F7, `fromUnits.ts`, issue #482; such a feed writes the unit's own rain, [§ Unit rain series](#unit-rain-series-209_unit_rain_seriessql)) |
| `target_kind`, `target_name` | The series the values merge into (`time_series (project_id, kind, name)`). `UNIQUE (project_id, target_kind, target_name)`: one feed per series. A fetched value replaces only a day the feed wrote itself, or fills an empty one; an uploaded or imported value is kept, and a gap never erases ([§ Feed days](#feed-days-031_feed_dayssql)). A CHIRPS feed writes nothing into a series holding another product or version (032, [§ Series provenance](#series-provenance-032_series_provenancesql)) |
| `enabled`, `schedule` | `schedule` is always `daily` (CHECK, 111: no source publishes more often; the migration turned `hourly` feeds daily) |
| `acting_user_id` | The owner who last saved it (stamped by the trigger). Fetches run as this user under RLS and need editor at run time. `ON DELETE SET NULL`: a deleted account leaves the feed, skipped until an owner saves it |
| `created_by`, `created_at`, `updated_at` | `updated_at` is the feed's version: a fetch result for an older version is dropped |
| `last_scheduled_at` | When the scheduler last claimed it (the schedule's clock) |
| `last_attempt_at`, `last_success_at`, `consecutive_failures`, `last_error` (≤ 500, sanitised), `last_data_date`, `last_value`, `last_meta` (≤ 4 KB) | Health, written only by the functions below. `last_meta.through` is the last day the latest successful fetch asked for, the fetch window's progress through days with no data (#29); `last_meta.merged` the days it wrote and `last_meta.kept` the days it left holding a value it didn't write (#30); `last_meta.finalThrough` (CHIRPS) the last day through which the series holds final values, checked by the ingest and not re-read by the next window (#69); `last_meta.filesChecked` / `recheckDaysRead` / `revisionXmin` (CHIRPS) the re-check of cached finals, § Re-checking cached finals (210); `last_meta.gapEra5l` / `gapImergLate` (the CHIRPS feed whose cells the runs read, while `settings.gapRain` asks for the product) and `gapImergFinal` / `gapImergLate` (a land unit's own CHIRPS feed, while `settings.unitRain.satelliteUnits` gives the unit IMERG; 437) what that fetch's fill made of it, `ok`, `not_ready` or `failed:<format\|unavailable\|refused>`, merged in after the ingest by `app_record_gap_fill` (254_feed_gap_fill_outcome; only the running feed_fetch job of that feed, queued as the caller; never an error's text) |
| `replace_series_from` | An owner's confirmation that the feed may replace its target series, which holds another product or version (032): what it held then, `CHIRPS/2.0`, or `''` for an unrecorded one. The ingest stages the new record (`feed_stage`, below) and swaps it in whole only while the series still holds exactly that, then clears it (`app_feed_replace_done`). The swapped-in record is all the feed's days (`feed_id` / `feed_days` cover it), so its later re-reads still revise them. Setting it restarts the feed's history like a re-target; re-targeting without a new one clears it; any change to it, the target or the config (its `unit` and `boundary` marks aside, 358) discards the stage. Since 296 (`296_feed_area_replace.sql`) it may also be `area:<product/version>` (`area:` for a source with no version, `agera5_et0`): the owner confirmed re-reading the feed's whole record over its new cells, staged the same way; the swap replaces only the feed's own days (`feed_days`) and keeps a person's, with the product days (292) rebuilt from the stage ([architecture.md § Data feeds](./architecture.md#data-feeds)) |
| `replace_config_from` | With an area confirmation only (`CHECK`; 296): the config the series' record was read over, which withdrawing the replacement (`replaceSeries: false`) puts back. `data_feed_stamp` clears it with any confirmation that isn't an area one, and `app_feed_replace_done` once the swap is in |
| `fetch_job_id`, `fetch_start`, `fetch_end` | The newest fetch sent to the fetcher Lambda whose answer isn't applied yet, and the days it asked for (029, #31). All three or none; no foreign key (finished jobs are purged). Written only by `app_begin_feed_fetch` (directly, or through `app_begin_station_fetch`, 363) / `app_take_feed_fetch` |

- **RLS**: SELECT for viewers; INSERT / UPDATE / DELETE for owners, with the
  acting user equal to the signed-in user. The `data_feed_stamp` trigger runs
  on `water_app`'s writes only: it stamps the acting user, keeps the id,
  project and creator, and never lets a direct write set health (an owner
  can't forge "last success"), nor the fetch columns. Changing the source,
  config or target clears the health and the fetch columns (and discards any
  `feed_stage`); switching a feed back on makes it due at once. A config
  change confined to its marks, `unit` (Rain for each unit) or `boundary`
  (the catchment boundary's feeds), the place its cells came from rather
  than what it reads, keeps all of them (358_feed_mark_keeps_progress,
  followups F7b): the trigger compares the config without those two keys.
- **`SECURITY DEFINER` helpers** (`water_app` only, revoked from `PUBLIC`):
  - `app_due_feeds(limit, all, projects)` (027; `projects` since 322): the
    scheduler, no user context. Lists enabled feeds with an acting user that
    are due, longest-waiting first, stamping nothing; `all` lists every
    enabled feed (`pnpm dev:feeds:run`). `projects` (default NULL, every
    project's, as production calls it) keeps only those projects' feeds,
    before the limit: the e2e suite's scoped tick, so other projects' due
    feeds can't crowd its own out of the listing (issue #784). Returns id,
    project and acting user only.
  - `app_claim_feed(feed, all)` (027): claims one feed for the transaction's
    user, who must be its acting user: still enabled and due, `FOR UPDATE
    SKIP LOCKED` (`FOR NO KEY UPDATE SKIP LOCKED` since 322, which a foreign
    key's `FOR KEY SHARE` passes: "Run now" queues its job and then makes the
    feed's bucket row, and against `FOR UPDATE` that deadlocked with a tick
    claiming the feed meanwhile, issue #784), stamping `last_scheduled_at`. The scheduler queues the
    fetch in the same transaction, so a rollback releases the claim (#32).
    Replaces 018's batch `app_claim_due_feeds`, whose claim committed apart
    from the enqueues.
  - Due (`app_feed_is_due`, 027, a plain function only the two above call):
    never scheduled; or not scheduled within a day, with a minute's slack;
    or, for a **`chirps_gefs`** feed, scheduled before the latest 12:00 UTC
    (after the copy's morning GEFS runs, #33; 438, 08:45 in 027), and for an **`ecmwf_ens`**
    feed before the latest 15:30 UTC (after the copy's ECMWF runs; 436, 14:00 in 253); or, while failing, after
    15 min × 2^(failures − 1), capped at the day. UTC whatever the session
    time zone. 111 dropped the hourly interval; the `schedule` argument
    stays so the callers are unchanged. 242 adds the feed's `last_error`:
    when it is a refusal (it starts `the source refused this server’s
    requests`, `FEED_REFUSED_PREFIX` in `feeds/errors.ts`: the source
    answered HTTP 403), the failing backoff is 2 h × 2^(failures − 1)
    instead, still capped at the day ([architecture.md § Data feeds →
    Throttling](./architecture.md#data-feeds)). 243 rewrote it as "never
    scheduled, or `app_feed_next_attempt` has come", same signature and
    behaviour.
  - `app_feed_next_attempt(source, schedule, failures, last_scheduled_at,
    last_error)` (243, plain, pinned `search_path`, executable by
    `water_app`): the first instant `app_feed_is_due` turns true, so the
    backoff arithmetic lives in one place; NULL when never scheduled. The
    feed list (`feeds/store.ts`) returns it as `nextAttemptAt` for an enabled
    feed with an acting user, null otherwise. 377 gives a throttle its own
    floor: when `last_error` matches `^the source is unreachable: HTTP
    (429|503): the source asked us to slow down` (`FeedThrottledError`), the
    failing backoff is 1 h × 2^(failures − 1) and at least the
    `Retry-After: N s` the message names, still capped at the day (issue
    #877).
  - Held while a fetch is out (`app_feed_fetch_out(fetch_job_id, now)`, 276,
    plain, pinned `search_path`, revoked from `PUBLIC`): `app_due_feeds` and
    `app_claim_feed` skip a due feed whose `fetch_job_id` names a
    `feed_fetch` job that last started (`job.started_at`) within a day, so a
    feed waits for its own answer instead of sending another request that
    supersedes it; `all` ignores the hold. After a day (an answer lost for
    good), or once the job is purged, the feed is due as before.
    `app_feed_is_due` and `nextAttemptAt` don't see the hold: the feed list's
    time is the earliest one ([architecture.md § Data feeds →
    Schedule](./architecture.md#data-feeds)).
  - `app_record_feed_checked(feed)` (027): a fetch whose forecast issue was
    older than the one merged, dropped by the ingest: stamps
    `last_attempt_at` only, as an editor.
  - `app_record_feed_result(feed, ok, last_date, last_value, error, meta)`:
    the fetch's outcome, as the job's user, who must be an editor of the
    feed's project. `last_data_date` only moves forward.
  - `app_feed_schedule_failed(feed)`: the scheduler couldn't queue a fetch as
    the acting user (RLS refused: no longer an editor); records a fixed
    message.
  - `app_feed_replace_done(feed)` (032): the ingest replaced the target
    series under the owner's confirmation; clears `replace_series_from`, as
    the job's user, who must be an editor (an editor can't write `data_feed`
    directly).
  - **`data_feed_credential`** (321, issue #784): a `station_api` feed's key,
    one row per feed. `feed_id` (primary key, cascades with the feed),
    `project_id` (cascades), `sealed` (≤ 6000: the key sealed by the API to
    the fetcher's public key, X25519 + HKDF-SHA256 + AES-256-GCM with the
    feed's id as additional data, `feeds/credential.ts`; nothing in the
    database, the API or the production worker can open it, and a sealed
    value copied onto another feed's row doesn't open), `hint` (exactly 4
    characters: the secret's last four, kept only for a secret of 16 or
    more, else NULL), `updated_at`, `updated_by` (`ON DELETE SET NULL`).
    Apart from `data_feed` so that viewers, who read `data_feed`, never read
    it, and so that replacing a key keeps the feed's progress
    (`data_feed_stamp` fires only on `data_feed`). RLS: SELECT editors (the
    fetch job reads it as the feed's acting user and passes the sealed bytes
    to the fetcher unopened, `feeds/store.ts feedForJob`); INSERT / UPDATE /
    DELETE owners. Trigger `data_feed_credential_stamp` (pinned
    `search_path`): the feed must be the row's project's (else
    `foreign_key_violation`) and a `station_api` feed (else
    `check_violation`); it stamps `updated_at` and `updated_by` (the caller)
    when the key changes, and leaves them, bar clearing `updated_by`, when it
    doesn't. The routes delete the row when a feed moves off `station_api` or
    onto auth `none`. `app_feed_credential_state(feed)` (`SECURITY DEFINER`,
    `water_app` only): what the feed list shows, to viewers too,
    `{ saved, hint, updatedAt }` (the hint only to an editor or owner), NULL
    for another source or a caller who can't read the feed; never `sealed`.
  - **`feed_stage`** (032): one row per feed with a confirmed replacement
    being backfilled: `start_date` + `values` (≤ 60 000, the new record so
    far), the `product` / `product_version` it will be labelled (both NULL,
    since 296, for a source with no version: an `agera5_et0` area
    replacement), the `replace_from` it was confirmed against,
    `agera5_days` / `power_days` (296: which reference ET product each staged
    day came from, swapped in as the series' `feed_agera5_days` /
    `feed_power_days`), `updated_at` (when it last grew:
    a day without growth is `rebuild-stalled`). Cascades with the feed and
    the project. RLS: SELECT viewers; INSERT / UPDATE / DELETE editors, for a
    feed of the same project (the ingest writes it as the feed's acting user;
    an owner's save of the feed discards it through `data_feed_stamp`).
    Nothing reads it for a run: runs read `time_series` only.
  - `app_feed_fetch_now(feed)` (032): "Run now" while the feed's fetch is
    pending but waiting (a backfill's next window, a retry): makes that job
    due now, as an editor, and says whether it moved one (`water_app` can't
    UPDATE `job`).
  - `app_feed_take_run_now(feed, capacity, refill_seconds)` (111): takes one
    "Run now" press from the feed's token bucket, as an editor of its
    project; returns 0, or the seconds until a press is back (taking
    nothing). The route passes `RUN_NOW_RATE` (6, one back every 600 s) and
    calls it only for a press that queued or pulled a fetch, in the press's
    transaction, so a refusal rolls the enqueue back. The bucket is
    **`data_feed_run_now (feed_id PK → data_feed CASCADE, tokens,
    refilled_at)`**, the `api_key_throttle` pattern: RLS on with a policy
    that matches no row, so `water_app` neither reads nor refills it; only
    this function does. No personal information.
  - `app_feed_fetch_job(job, feed)`: for the production worker's
    `ingest-results` messages, the project and acting user of a real
    `feed_fetch` job of that feed, or nothing.
  - `app_begin_feed_fetch(feed, job, start, end)` (029): a `feed_fetch` job
    about to send its request records itself and its window. The caller must
    be an editor running that job (a `running` `feed_fetch` of this feed, as
    the caller).
  - `app_begin_station_fetch(feed, job, start, end, cap)` (363): a station
    API feed's `app_begin_feed_fetch`, only while its project has fewer than
    `cap` (1–10; the worker passes 2) other station fetches out
    (`app_feed_fetch_out`), counted under a per-project advisory lock; false,
    recording nothing, otherwise. Same caller check.
  - `app_take_feed_fetch(feed, job)` (029): the `feed_ingest` job claims the
    window of the fetch it answers and clears the columns in one statement
    (`FOR UPDATE`, `FOR NO KEY UPDATE` since 322, so a second ingest of the
    same answer waits, then gets nothing, while a "Run now" checking the
    feed's foreign key meanwhile doesn't deadlock with it). No row: not the feed's newest fetch, or already applied, so the
    answer is dropped.
- Grants: `SELECT, INSERT, UPDATE, DELETE` to `water_app`. Indexes: the
  unique constraint covers `project_id`; `acting_user_id`, `created_by`; and
  `last_scheduled_at` (partial, enabled with an acting user) for the listing.
- `feeds/feeds.db.test.ts` checks the RLS with positive controls, the forged
  health, the schedule (the GEFS due time under a far-off session time zone,
  an enqueue failing mid-tick), the acting user losing the role, and the
  ingest hand-off (the window check, late and redelivered answers, the fetch
  columns' guards).

### The CHIRPS cell cache (208_chirps_cell_cache.sql)

`chirps_cell_year`: CHIRPS v3 daily values per 0.05° grid cell and year,
shared by every project's CHIRPS feeds so each cell is read from CHC once
(issue #482 part A, [architecture.md § Data feeds](./architecture.md#data-feeds)).
Reference data: no `project_id`, nothing about anyone.

| Column | Holds |
| --- | --- |
| `origin` | `chc` (the real files) or `fixtures` (`FEED_SOURCE=fixtures`'s synthetic grids), kept apart so a database that ran on the fixtures never serves them to a live feed |
| `product` | `sat` (from 1998) or `rnl` (from 1981), never mixed |
| `row_idx`, `col_idx` | The CHC grid cell: row 0–2399 from 60° N, column 0–7199 from 180° W (`feeds/cellCache.ts` `chcCell`) |
| `year` | From the product's first year (`CHECK`) |
| `vals` | `real[366]` from 1 January: `NULL` not fetched (or not published), `NaN` no data (the sea). The 366th stays `NULL` in a common year |
| `final` | `boolean[366]`, never `NULL`: whether each day's value came from the final file. Per day, so a preliminary value filling a gap in the archive never makes the finals after it look preliminary |
| `final_through` | A summary of `final`: the day before the row's first preliminary value (31 December when it holds none; `CHECK` inside the year, or the previous year's 31 December) |
| `fetched_at` | When a merge last changed the row |

- **Primary key** `(origin, product, row_idx, col_idx, year)`: the reads
  (`feeds/cellCacheStore.ts readCellCache`, a feed's cells over the years
  its window spans) use it. No foreign keys.
- **RLS**: SELECT for any signed-in session (`app_current_user_id() IS NOT
  NULL`, the reference-data pattern of `evaporation_cell_reference`); no
  write grant to `water_app` (`catalogue.db.test.ts` `READ_ONLY`).
- **`chirps_cache_merge(feed, origin, product, first, read, rows, cols, vals)`**
  (`SECURITY DEFINER`, `search_path` pinned, `water_app` only): the one
  write path. The caller must be running a `feed_fetch` or `feed_ingest`
  job of that feed (its lease live), still be an editor of its project, and
  the feed must be a CHIRPS feed of that product. That the cells are the
  feed's own and the days inside its window is checked by the ingest before
  the call (`feeds/ingest.ts fromCells`). It checks every value (0–2000
  mm or NaN; a value on every day read, none on a day not read), the days
  (from the product's first day, never after today UTC; no preliminary
  `rnl`), the cells (on the grid, at most 100, strictly in (row, column)
  order: the lock order, so two merges never deadlock) and refuses the
  whole fetch otherwise (`23514`). A final value lands on a day not final;
  a preliminary one only on a day whose value isn't final; a final over a
  different final doesn't land (since 210: the re-check, below, is the one
  path that replaces a final), and puts that day's file first in the
  re-check. It locks each row it touches (creating it empty first),
  recomputes `final_through`, records each final file's tag in
  `chirps_file` (210's optional ninth argument, per day), and returns the
  cell-days changed.
- Size: about 1.5 KB a row, so a 100-cell feed over 1981–2026 is about 7 MB
  ([deployment.md § Costs](./deployment.md#costs-rough-idle-to-light-use)).
- `feeds/cellCache.db.test.ts` checks the access (positive controls), the
  function's refusals and its final-over-preliminary rule, and the feeds end
  to end through it.
- 208's reserved `source_etag` column was dropped by 210 (never written; a
  tag belongs to a file, not a cell row).

### Re-checking cached finals (210_chirps_final_recheck.sql)

CHC rewrites published CHIRPS finals in place with no version bump; these
three tables let the cache notice and re-read them
([architecture.md § Data feeds → Re-checking finals](./architecture.md#data-feeds)).
Reference data like `chirps_cell_year`: no `project_id`, SELECT for any
signed-in session, no write grant to `water_app` (`catalogue.db.test.ts`
`READ_ONLY`), written only by the functions below.

| Table | Holds |
| --- | --- |
| `chirps_file` | One row per `origin`, `product` and `day` (one final file): `tag` (ETag, else `lm:` + Last-Modified; NULL not known, for rows cached before 210, read again once), `checked_at` (last read or HEAD; NULL: check first), `claim_job` and `claim_until` (the fetch job asked to check it, leased for 30 minutes; a plain uuid, no foreign key), `revised_at` and `revisions`. Index `(origin, product, checked_at NULLS FIRST, day)`, the claim's order. 210 made a row with no tag for every final already cached |
| `chirps_cell_stale` | A cached final whose file changed since it was read: `(origin, product, row_idx, col_idx, day)`, `marked_at`. Read again by the next fetch of a feed over the cell |
| `chirps_revision` | A day whose cached finals changed (`seq`, `origin`, `product`, `day`, `cells_changed`, `tag_before`, `tag_after`, `detected_at`, and `xid`, the writing transaction, `xid8`; index `(origin, product, xid)`): the record of the revision, and what each feed refreshes its series from |

- **`chirps_recheck_claim(feed, origin, product, rows, cols, heads, reads,
  interval_days)`** (`SECURITY DEFINER`, from a running `feed_fetch` job of
  that CHIRPS feed only): up to `reads` (≤ 10) days to read again for the
  cells (their stale days, kind `reread`; then untagged files they hold
  final, not checked in a day, `verify`) and up to `heads` (≤ 40) tagged
  files not checked within `interval_days` (1–3650), oldest checked first
  (`head`), none still leased. A claimed file gets `claim_job` and
  `claim_until = now() + 30 minutes`, `FOR UPDATE SKIP LOCKED`; its
  `checked_at` moves only when the answer is applied, so a fetch that never
  answers defers nothing for long.
- **`chirps_recheck_apply(feed, fetch_job, origin, product, head_days,
  head_tags, read_days, read_tags, rows, cols, vals)`** (`SECURITY
  DEFINER`, from a running `feed_fetch` or `feed_ingest` job of that feed,
  `fetch_job` being that feed's own `feed_fetch` job, queued as the caller,
  else `42501`): a HEADed file counts only when `fetch_job` claimed it; a
  changed tag marks every cached final of its day stale and takes the new
  tag. A day read is taken only when `fetch_job` claimed it or it is stale
  for one of the cells (any other, a late answer whose lease lapsed, is left
  alone); bad values, tags and shapes refuse the whole answer (`23514`);
  its values land as final, replacing a different final, and clear the
  cells' stale rows; when its tag wasn't known and the values differ, or
  the tag changed since recorded, the other cells' finals of the day become
  stale too. A day whose values changed is logged in `chirps_revision`.
  Lock order as the merge's (cell rows, then file rows by day).
- `chirps_feed_job`, `chirps_tag_ok` and `chirps_final_through` are the
  shared checks (invoker rights, called from the functions above).
- `data_feed.last_meta.revisionXmin` (a CHIRPS feed's, kept by the ingest):
  the transaction id its next refresh of revised days reads `chirps_revision`
  from; cleared with the rest of `last_meta` when the feed is saved, so a
  saved feed starts from now. A marker past every transaction id there is
  (a database restored from a dump numbers them afresh) starts from now too
  (`cellCacheStore.ts revisedDays`).
- `feeds/recheck.db.test.ts` checks the access (positive controls), the
  claim's order and bounds, the apply's rules and refusals, and the loop end
  to end on the rewrite fixture.

### Mirror revisions (245_mirror_revision.sql, 246_mirror_revision_parts.sql)

Issue #604 moves CHIRPS onto a copy we control: a Zarr store per product
with a `manifest.json` beside it, whose `revision` goes up only when CHC
rewrote a file *and* the values changed, each time appending a `changes`
entry `{revision, days: [from, to], cellsChanged, maxAbsDiff}` (design D8).
This is how such a revision reaches the cell cache without a feed (D9):
it marks the cached finals stale, and the re-check above does the rest.

| Table | Holds |
| --- | --- |
| `mirror_manifest` | One row per `origin` and `product` (primary key): `revision` (≥ 1), the revision of the copy the cache was last brought up to; `applied_at`; `manifest` (`jsonb`, the manifest as applied, its `changes` cut to the entries that apply marked, as the tick passes them: the record of the revision). No foreign keys |
| `mirror_change` (246) | One row per run of days of an entry of a revision's `changes` an apply marked (an entry larger than a part is split by days, a row per run): `origin`, `product`, `target_revision` (the revision it was applied for), `idx` (the entry's place among that revision's entries to mark) and `day_from` as primary key; the entry's own `revision`, the run's `day_from`/`day_to`, the grid cells `r0`–`r1`, `c0`–`c1`; `applied_at` (indexed with origin and product). What a resumed apply skips, and what a fetch queued before `applied_at` checks its finals against. Pruned 30 days after its revision is recorded. No foreign keys |
| `mirror_copy` (246) | One row per `origin` and `product` (`sat`, `rnl` or `prelim`; since 252 also `era5l` and `imerg_late`; primary key): the copy's manifest as the worker's tick last read it: `revision`, `final_through` (null for `prelim` and `imerg_late`), `prelim_through` (null for `rnl` and `era5l`), `seen_at`. What the API shows of the copy (only the worker can reach it). No foreign keys |

- **RLS**: reference data like `chirps_cell_year`: SELECT for any
  signed-in session, no write grant to `water_app` (`catalogue.db.test.ts`
  `READ_ONLY`), each table written only by its function below.
- **`app_mirror_apply_revision(origin, product, revision, changes,
  manifest)`** (`SECURITY DEFINER`, `search_path` pinned, `water_app`
  only, and only from a session with **no user and no API key**, the
  worker's tick under `withoutUser`, else `42501`): returns `(revision,
  applied, marked)`. A `revision` at or below the stored one changes
  nothing and returns the stored one with `applied = false` (a tick that
  raced another, or a manifest read before the last apply). Otherwise each
  entry of `changes` (a list of the manifest's entries; those at or below
  the stored revision are skipped, though the tick passes only the newer
  ones, below) with `cellsChanged > 0` marks stale (`chirps_cell_stale`) **every cached
  final** of its days inside the manifest's `region`, or inside the entry's
  own optional `region` `{w,s,e,n}` (which must sit inside the manifest's);
  then the row takes the new revision and manifest, and `marked` counts the
  cell-days newly marked.
  - **Which cells, and why all of the region's.** The manifest's `changes`
    name no cells (`cellsChanged` is a count), and a list for a region-wide
    rewrite would be 341,000 cells. So the function marks every cell the
    cache holds a final for on those days, inside the region: only cells
    some feed asked for, so the marking is small. Over-marking costs one
    re-read from the copy of a value that turns out unchanged (the re-read
    clears the stale row and logs nothing); under-marking would leave a
    wrong value cached for good. Preliminary values are never marked (their
    final replaces them anyway), nor cells outside the region (the copy
    can't serve them), nor the other origin's rows.
  - **No `chirps_revision` row here.** That table means "these cached
    finals changed", and every CHIRPS feed recomputes its series from the
    cache for each logged day (`refreshRevisedDays`). Logged before any
    value moved, it would make every feed recompute up to a revision's days
    from the old values for nothing, and the day would be logged again when
    the re-read lands. The re-read (`chirps_recheck_claim` `reread`, then
    `chirps_recheck_apply`, 210) logs each day whose values really changed,
    and the feeds refresh from that as for a file CHC rewrote.
  - **Bounds** (else `23514`, nothing marked or recorded): origin `chc` or
    `fixtures`, product `sat` or `rnl` (since 252 also `era5l` and
    `imerg_late`); revision ≥ 1; the manifest an object
    of at most 4 MB naming the same product and revision, with `grid.step`
    the product's (0.05, or 0.1 since 252) and a `region` on that lattice (exact: `jsonb`
    numbers are `numeric`; `mirror_region_cells` turns it into row and
    column ranges); at most 1000 entries, each with an integer `revision`
    no later than the manifest's, ISO `days` running forwards over at most
    366 days from the product's first day to today (UTC), a non-negative
    integer `cellsChanged` and a non-negative `maxAbsDiff`. (245 also
    refused a call of more than 4000 days; 246 applies it in parts.) The
    1000-entry bound is on what one call is given, not on the manifest:
    `changes` only grows (neither `ingest/manifest.py` nor the daily run
    trims it), so the tick passes only the entries above the stored
    revision, and a backlog of more than 1000 in batches (below).
  - **In parts (246).** The function now returns `(revision, applied,
    marked, remaining)`. The entries to mark (above the stored revision,
    `cellsChanged > 0`, in list order) are taken day by day, up to **4000
    days** and **1,000,000 estimated cell-days** a call
    (`MIRROR_PART_DAYS`, `MIRROR_PART_CELL_DAYS` in
    `feeds/mirrorRevision.ts`), and always at least one day; an entry that
    doesn't fit is split by days, and each run of days marked is a
    `mirror_change` row. Each call marks its part, logs its runs, and
    commits. `remaining` (entries not wholly marked) > 0 means call again
    (`revision` is still the old one, `applied` false); the last part
    records the revision (`applied`, `remaining` 0). A call skips what is
    already logged for the same revision when it is a prefix of this
    call's entries, run after run (each entry's runs back to back from
    its first day, each entry whole before the next, the same revision and
    cells; else that log is dropped and it starts over, re-marking:
    harmless), and goes on from the day after the last run, so a worker
    that dies between parts resumes on the next tick, inside an entry too,
    and one that dies inside a part rolls it back whole.
  - **Why a cell-day budget (246).** The days bound alone didn't bound the
    work: a part's stale rows are its days times every cached final cell
    of the region, so 4000 days over a few thousand cached cells is tens of
    millions of rows in one statement. Past the worker's time (300 s, the
    tick's own 60 s) the part rolls back, logs nothing, and the next tick
    tries the same part again, for ever. So each call counts the
    `chirps_cell_year` rows the cache holds inside the region, by year
    (one grouped index scan), and estimates a day as that year's count: an
    upper bound on its stale rows (it counts preliminary and empty days
    too). A million rows is seconds on the minimal tier's database, and
    with 3000 cached cells still 333 days a part.
  - **The baseline (246).** With no revision stored (the first manifest of
    an origin and product the cache sees: the cutover to
    `CHIRPS_SOURCE=mirror`), the entries are checked but not what is
    marked: the call marks **every cached final in the region** instead,
    one entry per year the cache holds a cell of, the whole region, in the
    same parts, then records the revision, so it happens once. Why: the
    cache holds finals read from CHC's own files; CHC may have rewritten
    some before the copy existed, which the copy holds revised, but its
    `changes` start with the copy's own history, and with the copy as
    source no fetch HEADs CHC's files any more (`claimRecheck`). Without
    the baseline such a final would never be read again. It costs one
    re-read from the copy of each cached final, which clears the mark and
    logs nothing where the value is the same. A cell first cached during
    the baseline was read from the copy (or is caught by the race rule
    below), and a year first cached in the middle changes the entries, so
    the log starts over (bounded: one restart per year).
    **Why parts, not one transaction:** CHC has rewritten years at once (the
    2024 dailies, the annual NetCDFs); a whole `rnl` rewrite is 16,000 days.
    One transaction would hold every one of those days' file rows, stalling
    every CHIRPS fetch behind it, and a timeout would throw all of it away.
    Parts of 4000 days take seconds each, and progress survives.
  - **Locks (246).** The product's advisory lock is taken exclusive,
    waiting at most 30 s (`lock_timeout`); the file rows at most 500 ms. An
    inline fetch holds the file rows of its claimed days and then, in its
    merge, waits for the same advisory lock shared: without the short
    timeout the two would deadlock. A timeout (`55P03`) refuses the call
    whole, and the tick tries again next time.
  - **Locks**: an advisory lock on the origin and product (two ticks never
    apply at once, even before the first row exists), then each day's
    `chirps_file` row in day order, under which its stale rows are written:
    210's rule, so it never waits on a re-check's stale rows while holding
    them. Cell rows are only read.
- **`app_mirror_revision(origin, product)`** (`SECURITY DEFINER`, the same
  no-user caller only): the stored revision, `NULL` when none, so the tick
  calls the apply only when the manifest's is newer.
- `mirror_worker_context()` (no user, no API key; as 051's
  `alert_worker_context`) and `mirror_region_cells(region)` are the shared
  checks (invoker rights).
- **The stale-mark race (246).** A fetch that read a value from the copy
  before a revision, and lands it after the revision was marked, used to
  write the old value back as current, for good. Two ways, both closed:
  - `chirps_recheck_apply` cleared the revision's marks for the days it
    re-read. It now clears only a mark whose `marked_at` is no later than
    `chirps_read_since(fetch job)`: the fetch job's `created_at` (every
    read of that job, every attempt, comes after it; `started_at` would
    not do, as an answer to an earlier attempt of the same job can land
    after a retry). A mark made later stays, and a later fetch reads the
    day again. The apply, a HEAD that finds a rewritten file, and the
    merge below refresh the `marked_at` of a mark already there
    (`ON CONFLICT … DO UPDATE`), so an old mark counts as new.
  - `chirps_cache_merge` (and the re-check's re-read) could cache an old
    final for a cell the revision didn't mark because nobody had cached it
    yet. Each now ends with `mirror_mark_raced(origin, product, since,
    days, rows, cols)` (owner-only): every final it read on a day and cell
    inside a `mirror_change` row applied after `since` is marked stale.
    Both take the product's advisory lock **shared** before writing, and
    the apply takes it exclusive: so the apply either sees the fetch's
    committed cells and marks them, or committed its `mirror_change` rows
    before the fetch looks. For a `feed_ingest` (production's CHC path)
    `since` is the `created_at` of the `feed_fetch` its answer is to.
  - Signatures unchanged (piece C calls them as they are). Over-marking
    costs one more read of an unchanged value; under-marking kept a wrong
    value cached.
- **`mirror_copy` and `app_mirror_record_copy(origin, product, manifest)`
  (246)** (`SECURITY DEFINER`, the same no-user caller only): the worker's
  tick records each product's manifest (`sat`, `rnl`, `prelim`) whenever
  it changed, a new month as well as a revision: `revision`,
  `finalThrough`, `prelimThrough` (bounds, else `23514`: the manifest an
  object of at most 4 MB naming the product, an integer revision ≥ 1, each
  day null or an ISO date from 1981-01-01 to today, no `finalThrough` for
  `prelim`, no `prelimThrough` for `rnl`). The API, which can't reach the
  copy, reads it as any signed-in session: `SELECT product, revision,
  final_through, prelim_through, seen_at FROM mirror_copy WHERE origin =
  $1` (`mirrorCopy(db, origin)` in `feeds/mirrorRevision.ts`, with
  `cacheOrigin()`).
- The typed wrappers are `backend/src/feeds/mirrorRevision.ts`
  (`applyMirrorRevision`, one part; `mirrorRevision`; `recordMirrorCopy`;
  `mirrorCopy`). The worker tick is `backend/src/jobs/handlers/mirror-tick.ts`,
  called by `runTick` before it queues the due feeds, only with
  `CHIRPS_SOURCE=mirror`: per product one manifest request at most (a
  conditional GET on S3, a stat on a `file://` copy), nothing more when its
  ETag (or size and mtime) is the one this process already handled; it
  records the manifest (without its `changes`), and for `rnl`/`sat`
  applies a newer revision in parts within the tick's time (60 s, 10
  parts per product), the rest next tick. What each call is given is
  `nextBatch(manifest, stored)`: with no stored revision no entries (the
  baseline); else only the entries above the stored revision, all of them
  to the manifest's revision when they are at most 1000, or else the first
  ones up to the last revision they hold whole, recorded as that revision
  (the stored manifest says so), the next batch going on from it. One
  revision of more than 1000 entries on its own (never seen: CHC's largest
  rewrite is about 45 entries) is passed as one entry per year it touches,
  from its first to its last changed day that year over the whole region:
  more marked than changed, but never stuck. A failure is logged (`mirror_revision_failed`, or
  `mirror_revision_busy` on a lock timeout) and retried next tick; the rest
  of the tick goes on. With `CHIRPS_SOURCE=mirror` a fetch HEADs none of
  CHC's files for the `chc` origin (`claimRecheck`): the copy's revisions
  replace that re-check, and its stale days are still read again.
- `feeds/mirrorRevision.db.test.ts` checks the access (positive controls),
  what is marked and what isn't, that the re-check then claims the marked
  days, the revision rules and every bound, a revision of more than 4000
  days in parts and resumed after a crash (inside an entry too), an entry
  split by the cell-day budget over 3000 cached cells, the baseline (every
  cached final in the region once; the next revision only its changes),
  the race both ways (with positive controls), the HEAD guard and
  `mirror_copy`; `jobs/handlers/mirror-tick.db.test.ts` the tick end to
  end (nothing with `chc`; the baseline on first sight marks the finals
  read from CHC, the feed re-reads them, the second tick does nothing; a
  revision marks, the feed re-reads, its series changes with a History
  event; a baseline over several parts moves on tick after tick; a
  1500-entry list with five new entries; a backlog of 1400 in two
  batches; `mirror_copy` recorded, a new month too);
  `jobs/handlers/mirror-tick.test.ts` `nextBatch`.

### The cell cache's products and grids (252_cache_products.sql)

Round 4 of issue #604 adds two rain products to our copy, both on a 0.1°
grid over the same region: `era5l` (ERA5-Land daily precipitation, D15,
from 1950) and `imerg_late` (IMERG Late daily, D16, from 2000-06-01). They
go through the cell cache and the revision machinery above unchanged in
shape (`backend/src/mirror/grid.ts` `PRODUCT_GRIDS`;
[architecture.md § Our copy of the rain data](./architecture.md#our-copy-of-the-rain-data)).

- **Products.** Every `product` CHECK of `chirps_cell_year`,
  `chirps_cell_stale`, `chirps_file`, `chirps_revision`, `mirror_manifest`
  and `mirror_change` takes `sat`, `rnl`, `era5l` and `imerg_late`, and
  `mirror_copy`'s those and `prelim`. `mirror_copy` holds no
  `prelim_through` for `rnl` or `era5l` (`mirror_copy_no_prelim`) and no
  `final_through` for `prelim` or `imerg_late` (`mirror_copy_no_final`):
  IMERG Late's manifest runs through `prelimThrough`, since Late is never
  final. In the cache both new products' days are final (no later product
  replaces them; a new version of an IMERG day is a revision of the copy),
  so `chirps_cache_merge` refuses a `p` day for any product but `sat`.
- **Grids.** A row's `row_idx`/`col_idx` is a cell of its product's global
  grid, row 0 at 60° N and column 0 at 180° W: CHC's 0.05° grid (2400 ×
  7200) for `sat`/`rnl`, a 0.1° grid (1200 × 3600) for `era5l`/
  `imerg_late`. The 0.05° column CHECKs stay, and a per-product CHECK
  (`chirps_cell_year_grid`, `chirps_cell_stale_grid`,
  `mirror_change_grid`) keeps a 0.1° product's rows ≤ 1199 and columns
  ≤ 3599, so a 0.05° index written as a 0.1° one is refused rather than
  cached as another place's rain. A feed's 0.05° cell (r, c) lies in the
  0.1° cell (⌊r/2⌋, ⌊c/2⌋) (`feeds/cellCache.ts` `productCell`).
- **First days.** `chirps_cell_year_year` and `chirps_file_day` start
  `era5l` in 1950 and `imerg_late` on 2000-06-01 (`sat` 1998, `rnl` 1981).
- **Functions.** `mirror_cache_product`, `mirror_product_first_day`,
  `mirror_product_step` and `mirror_product_cell_ok` hold that table for
  the functions (the CHECKs spell it out). Replaced from their latest
  definitions with only the product checks changed: `chirps_feed_job` and
  `chirps_recheck_claim` (210), `chirps_cache_merge`,
  `chirps_recheck_apply`, `app_mirror_apply_revision` (its manifest's
  `grid.step` must be the product's, its regions on that step's lattice:
  `mirror_region_cells(region, step)`, which replaces 245's one-argument
  form) and `app_mirror_record_copy` (246). `chirps_feed_job` names, for
  `era5l` and `imerg_late`, a running job of **any** CHIRPS feed (no feed's
  config names them yet: `feeds/fromMirror.ts` `fillProductCache` fills
  them for a feed's cells from its fetch); for `sat` and `rnl` the feed's
  own product, as before.
- Tests: `src/db/migration-252.db.test.ts` (each CHECK and function, with
  positive controls), `src/feeds/productCache.db.test.ts` (a fill, a
  revision that marks and replays).
- **IMERG Final (`437_imerg_final_cache.sql`, issue #1007).** The cache
  takes `imerg_final` as 252 took `era5l` and `imerg_late`: every `product`
  CHECK above (and `mirror_copy`'s) names it; it is final, never
  preliminary (`mirror_copy_no_prelim`); on the 0.1° grid (the existing
  `*_grid` CHECKs cover it); from 1998-01-01 (`chirps_cell_year_year`,
  `chirps_file_day`, `mirror_product_first_day`); written by a running job
  of any CHIRPS feed (`chirps_feed_job`). `app_record_gap_fill` records its
  fill as `last_meta.gapImergFinal`. A land unit that chooses IMERG
  (`settings.unitRain.satelliteUnits`) has it filled on its own CHIRPS
  feed's fetch (`feeds/gapRainFill.ts` `fillUnitImerg`) and read into a run
  as `rain_imerg_mm@<unit>`, Final where held, else Late
  (`runs/unitImergInput.ts`; model.md §2.4h *A unit's satellite rain*). The
  functions are replaced from their latest definitions with only those
  changes; no table, policy or grant changes. Tests:
  `src/runs/unitImergInput.db.test.ts`, `src/db/catalogue.db.test.ts`.

### DWS gauge records (247_gauge_record.sql)

Issue #604's rule moves DWS feeds off DWS's site too (design D14): a DWS
feed with `DWS_SOURCE=store` reads its station's days from our own store
(`backend/src/feeds/fromGaugeRecord.ts`) instead of asking
`HyData.aspx` per feed. Three writers fill it, each its own **source**:

- `dws-request`: DWS's verified record of a station, held under DWS's
  permission (obtained through the client's hydrologist, 2026-10-28): its
  reply to a data request or the `HyData.aspx` pages saved from its site,
  loaded by the operator with a reference (`pnpm import:dws <file>
  --reference "…"`, `backend/scripts/import-dws.ts`, locally; in production
  `load-reference.yml` kind `dws`, `backend/src/geo/referenceLoad.ts`; both
  through `backend/src/feeds/gaugeRecordImport.ts`). The primary route for
  a station's history.
- `dws-web`: the weekly pass (`backend/src/ingest/dws.ts`), the newest two
  years of each station an enabled DWS feed names, handed over through the
  mirror bucket and loaded by the worker's tick
  (`backend/src/feeds/gaugeRecordLoad.ts`).
- `upload`: any other DWS daily table the operator loads
  (`pnpm import:dws … --source upload`, e.g. a page saved by hand).

| Table | Holds |
| --- | --- |
| `gauge_record` | One row per `origin`, `station`, `day` and `source` (primary key): the daily mean flow `value` in m³/s (null for a listed gap, e.g. quality 170; 0–100 000, never NaN), DWS's `quality` code as listed (1–8 letters or digits, or null), `fetched_at`, and `reference` (a `dws-request` row's reply). `station` is a river gauge code (`^[A-Z][0-9]H[0-9]{3}$`, the feed config's `DWS_RIVER_GAUGE`); `origin` is `dws` (from DWS) or `fixtures` (the synthetic page dev, CI and e2e read). No foreign keys |
| `gauge_record_span` | One row per `origin`, `station`, `source` and `day_from` (primary key): the days `day_from`–`day_to` that source was asked for, listed or not; `fetched_at` (the newest load merged into it) and `reference`. Overlapping or adjacent spans of one source merge as they are written. What tells a day DWS has no data for (inside a span, no row) from a day not loaded yet (no span). No foreign keys |
| `gauge_record_current` (view, `security_invoker`) | Per `origin`, `station` and `day`, the row of the best source (below): what a feed reads |

**Precedence.** Each source keeps its own rows, so a load never destroys
another's and a disagreement stays visible; the view picks per day
`dws-request`, then `dws-web`, then `upload` (`gauge_source_rank`):

- **A DWS reply first.** It is DWS's own extract of Hydstra, sent to us in
  writing for this use: the authoritative copy, and the only one we have
  permission to keep.
- **The web pass next.** The same verified data read from the public page,
  and fresher (weekly), so it fills every day a reply doesn't hold (the
  months since the reply was extracted above all). It doesn't override the
  reply on a day both hold: it is a scrape of a page whose layer DWS has
  seen fail (the ScriptServer page), with no terms.
- **An upload last.** A table of unknown provenance, used only where neither
  DWS source has the day.

A gap row is a row like any other: DWS listing a day with no value (170
"permanent gap") is an answer, and it wins over a lower source's value.

- **RLS**: reference data like `chirps_cell_year`: SELECT for any
  signed-in session, no write grant to `water_app` (`catalogue.db.test.ts`
  `READ_ONLY`).
- **`gauge_record_write(origin, station, source, from, to, days[],
  values[], quality[], fetched_at, reference)`** (invoker's rights,
  `search_path` pinned, closed to `water_app` and PUBLIC, as
  `authority_confirm_by_operator`): the operator's import, as the schema
  owner (`pnpm import:dws`, or the migrate Lambda's `dws` reference load).
  Replaces the source's rows over `from`–`to` (a day it no longer
  lists goes; other sources stay) and merges the span. Bounds (else
  23514): origin, source and station known; the span 1–7330 days (DWS's 20
  years a request) ending by today in South Africa; the arrays of one
  length, at most 7330 rows, each day inside the span and listed once; each
  value null or 0–100 000; each quality code 1–8 letters or digits;
  `fetched_at` not in the future; a `dws-request` load names its reply.
  A load no newer than the source's newest one already covering the whole
  span changes nothing (`applied = false`). One writer per station at a
  time (an advisory lock).
- **`app_gauge_record_load_web(origin, station, from, to, days[], values[],
  quality[], fetched_at)`** (`SECURITY DEFINER`, `water_app` EXECUTE, worker
  only: no user and no API key, 245's `mirror_worker_context`, else 42501):
  `gauge_record_write` with source `dws-web` and a span of at most 731 days.
- **`app_dws_feed_stations()`** (`SECURITY DEFINER`, worker only): the river
  gauges enabled DWS feeds name, in any project, each once, at most 500:
  the weekly pass's station list. Only public station codes leave with it.
- **Tests**: `feeds/gaugeRecord.db.test.ts` (a signed-in reader with a
  positive control, `water_app`'s refused writes, the worker-only
  functions, every bound, the precedence, the replace and the skip, the
  import of the synthetic reply, a store-backed fetch writing exactly what
  the live path writes, waiting for days the store doesn't hold, the
  tick's handover); `ingest/dws.test.ts`; `scripts/import-dws.test.ts`.

### Dam observations (261_dam_observation.sql, 278_dam_observation_sentinel.sql, 279_dam_outlines_sentinel.sql)

What satellites saw of each traced dam (issue #604 R5,
[architecture.md § Dam observations](./architecture.md#dam-observations)):
the wet area on a date, per source, in our own store. Two sources, both
Digital Earth Africa (CC BY 4.0): **`waterbodies`**, DE Africa Waterbodies'
per-waterbody series, for a dam matched to one waterbody; and **`wofs`**,
Water Observations from Space summed inside the dam's own outline, for
every traced dam (R5-C). Since 278 (issue #624) two more are allowed,
Copernicus Sentinel data processed by Digital Earth Africa and classified by
us inside the dam's own outline as WOfS is: **`s2`** (Sentinel-2 L2A
Collection 1, 10 m optical) and **`s1`** (Sentinel-1 RTC radar, a secondary
source). The Sentinel-2 pass writes `s2` (issue #624 step 4, off by
default); no pass writes `s1` yet. The worker writes them from the files the
fetcher's passes leave in the mirror bucket; no route writes them.

| Table | Holds |
| --- | --- |
| `waterbody_reference` | DE Africa Waterbodies polygons (the v0.0.3 historical extent): `uid` (primary key, the waterbody's geohash, `^[0-9a-z]{6,12}$`; the fetcher looks it up to the integer `wb_id` DE Africa's Waterbodies API names its series by, through their WFS, and keeps that in its status file, not here), `dataset` (`synthetic` for the committed fixture, else the operator's label), `geometry` (Polygon or MultiPolygon jsonb), its bounding box (`min_lon` … `max_lat`, indexed for the match's first pass), `area_m2` (geodesic), `source`, `loaded_at`. Global reference data like `dam_register_reference` (157): loaded by the operator (`pnpm import:waterbodies`, or `load-reference.yml` kind `waterbodies`), read-only to the app |
| `dam_waterbody_match` | One row per traced dam polygon (`feature_id`, primary key; `project_id`): `status` `matched` (one waterbody is essentially this dam), `merged` (the waterbody also holds other water, or the dam is split over several) or `none`; `uid` (the best overlap's, null for `none`); `dam_share` and `waterbody_share` (0–1: how much of the dam the waterbody covers, and of the waterbody the dam is); `reason` (only with `none`: `too_large`, its box is over 1° a side, past what `app_waterbody_candidates` takes; `too_complex`, the overlap spent its work cap; null when it was compared); `matched_at`. A dam that can't be compared is recorded `none` with its reason, so it leaves the tick's stale list (tried again on the next reload of the reference set) and WOfS still observes it. `uid` is no foreign key: a reload of the reference set replaces its rows, and the worker matches every dam again (`matched_at` older than the newest `loaded_at`). Thresholds: `backend/src/dams/observed/match.ts` |
| `dam_observation_load_mark` | Worker only, not project data. Per pass file (`source`, `key`: primary key): `last_good` (the status file's `lastGood` the key was last checked against), `fetched_at` (the file's `fetchedAt` last loaded), `targets` (for a Waterbodies uid, a SHA-256 of the matched dams' feature ids and `matched_at` it was loaded for; `''` for the feature-keyed sources, except an `s1` key whose radar is withheld, `S1_WITHHELD`, 283), `failed_at` (the last attempt failed; cleared by the next success), `updated_at`. A WOfS, `s2` or `s1` key also holds its `feature_id` (→ `map_feature` `ON DELETE CASCADE`, indexed; a CHECK requires it for exactly those three), so the mark goes with its dam. It lets a restarted or cold worker skip every file it already loaded without a GET (architecture.md § Dam observations) |
| `dam_observation` | One row per dam, `source` and `obs_date` (unique): `wet_area_m2` (the wet area seen, of the part seen clearly), `pct_observed` (0–100, the share of the outline seen clearly that date; for Waterbodies the API's `percent_observed` − `percent_invalid`), `upstream_key` (the Waterbodies uid, or the WOfS, Sentinel-2 or Sentinel-1 STAC item id), `loaded_at`. `obs_date` from 1984 (Landsat's record) |

- **Same project**: both project tables reach their dam through the
  composite key `(feature_id, project_id)` → `map_feature (id, project_id)`
  `ON DELETE CASCADE` (152's pattern for a feature's source and
  `node.area_feature_id`), so a row can't name another project's feature and
  goes with it; covering indexes on every foreign key.
- **RLS**: a project's viewers and above read its matches and
  observations; a farmer or contributor reads those of the dams on their own
  farms only (`app_farm_dam_features()`, `SECURITY DEFINER`, the dam
  features linked to the caller's farms in every project, read once per
  query); `water_app` holds SELECT and nothing else
  (`catalogue.db.test.ts` `READ_ONLY`). `waterbody_reference`: any
  signed-in session reads it. `dam_observation_load_mark`: owner only (RLS
  on, no policy, no privilege for `water_app`; `catalogue.db.test.ts`
  `OWNER_ONLY`), reached only through the two worker functions below.
- **A redrawn dam** (its geometry or kind changed) loses its match and its
  observations (`map_feature_outline_changed`, an AFTER UPDATE trigger,
  `SECURITY DEFINER` since the editor holds no DELETE on them); a rename
  doesn't. The worker matches it again on its next tick, and the passes
  observe the new outline.
- **The worker's functions** (`SECURITY DEFINER`, `water_app` EXECUTE,
  worker only: no user and no API key, 245's `mirror_worker_context`, else
  42501):
  - `app_dam_outlines()`: every dam polygon in any project (at most 5000,
    oldest traced first, `created_at` then `id`, so past the cap the most
    recently traced wait; the tick logs `dams_outline_cap` at the cap),
    with its match, `match_stale`, `matched_at` and the newest observation
    date per source (`waterbodies_newest`, `wofs_newest`, and since 279
    `s2_newest` and `s1_newest`): the match's input and the wanted list's
    outlines (a dam's `since`, and its `sinceBy` for the Sentinel sources).
    279 dropped and created it again from 261's definition with the two
    columns added (a function's result columns can't change in place),
    its grant to `water_app` restated.
  - `app_waterbody_candidates(w, s, e, n)`: the waterbodies whose box meets
    the dam's (a box of at most 1° a side; at most 200, most shared box
    area first).
  - `app_dam_match_write(feature_id, status, uid, dam_share,
    waterbody_share, feature_at, reason)`: records a match unless the
    feature changed since it was read (`applied = false`), and returns its
    `matched_at`; a dam that was `matched` and isn't now (or is matched to
    another uid) loses its `waterbodies` rows (`dropped`). `reason` only
    with `none` (else 23514).
  - `app_dam_load_marks()` and `app_dam_load_mark_write(source, key,
    last_good, fetched_at, targets, failed)`: read every load mark, and
    record one: loaded (or found already loaded) as of `last_good`, clearing
    a failure; or `failed`, which sets `failed_at` only. A WOfS, `s2` or
    `s1` key whose feature is gone records nothing (`applied = false`).
  - `app_dam_observation_load(source, key, dates[], wet[], pct[],
    upstream_keys[], fetched_at)`: one pass file. `waterbodies`: `key` is a
    uid and the rows go to every dam matched to it; `wofs`, `s2` and `s1`:
    `key` is a dam's feature id, refused (`applied = false`) when the feature changed after
    `fetched_at` (the outline the pass read may be gone) or is no longer a
    dam polygon. Rows are upserted by (dam, source, date), a row with
    unchanged values isn't rewritten, and nothing is deleted (a pass may
    send only the dates since the newest held). The target dams' rows are
    locked first, so a redraw can't slip between choosing them and writing.
    Bounds (else 23514): a known source and key; arrays of one length, at
    most 20 000 rows; each date 1984 to tomorrow (UTC), listed once; wet
    area 0 to 10¹² m², never NaN; share 0–100; each upstream key 1–200
    printable characters; `fetched_at` not in the future.
  - `app_dam_s1_withhold(key)` (283, issue #624 open question 3): removes
    one dam's `s1` rows (`removed`), for the dams tick to withhold radar
    the agreement hasn't passed (`DAM_OBSERVATIONS_S1` not `on`, or the
    dam's own agreement below the bar or under 10 pairs); `key` a dam
    feature id (else 23514). Its mark then holds `targets` `S1_WITHHELD`
    (a fixed SHA-256, `tick.ts`), so the key is due again when the dam
    starts or stops passing. A mark with `targets` `''` and a `last_good`
    is also the tick's record that the dam's radar is shown: its
    hysteresis (start at 85 %, stay down to 80 %) and its withholding of
    radar the status file no longer lists read it (architecture.md § Dam
    observations).
- **reference_load** takes kind `waterbodies` (named in 258, kept beside `dws` by 261), so a production load
  records its file like the other reference datasets.
- **Tests**: `dams/observed/observations.security.db.test.ts` (RLS with
  positive controls: a viewer, a farmer's own dam, nothing across projects;
  refused writes; the worker-only functions refusing a signed-in user);
  `dams/observed/observations.db.test.ts` (the worker's functions, every
  bound, the loader's targets; unmatching, redrawing (match and observations
  gone) against renaming (both kept) and deleting a dam);
  `dams/observed/tick.db.test.ts` (the tick, the pass and the load end to end
  on the synthetic set, and `runTick`'s `dams` result, under a skewed TZ;
  a dam too large and one too complex recorded `none` with their reasons
  while another project's dam is matched the same tick; the loads' cap,
  oldest first; a fresh process GETting nothing it loaded, and loading a
  newer file);
  `catalogue.db.test.ts`.

### Observed actual ET (277_et_observation.sql)

Satellite actual evapotranspiration (ETa) over each unit's farm parcels,
per dekad, in our own store (issue #623): the independent check on a unit's
modelled irrigation use. Two sources: **`wapor`** (FAO WaPOR v3
`L2-AETI-D`, 100 m, from 2018) and **`ssebop`** (USGS FEWS NET SSEBop v6,
1 km, from 2012, the fallback;
[data-sources.md § Observed actual evapotranspiration](./data-sources.md#observed-actual-evapotranspiration)).
The worker writes them, from what the fetcher's WaPOR pass handed over
([architecture.md § Observed actual ET](./architecture.md#observed-actual-et));
no route writes them, and nothing reads them yet (the comparison is #623
step 5). Nothing here feeds the engine.

| Table | Holds |
| --- | --- |
| `et_observation` | One row per unit (`node_id`, a node of kind `farm`), `source` and `dekad` (unique; the dekad's first day, the 1st, 11th or 21st, from 2012): `eta_mm_day` (the area-weighted mean over the valid part of the area, 0–50), `valid_share` (0–1, the share of the area with a valid pixel), `area_m2` and `mask` (`cropland`: the parcels ∩ WorldCover cropland; `parcel`: the whole parcels, where no land cover is loaded), the provenance `upstream_file`, `upstream_etag` (null when the file had none) and `upstream_version` (`WAPOR-3`, `v6.1`), `revision` (1 when first loaded, +1 each time a load changes the row: FAO rewrites files in place), `loaded_at` |
| `et_observation_load_mark` | Worker only, not project data. Per `source` and unit (`node_id` → `node` `ON DELETE CASCADE`; primary key): `last_good` (the status file's `lastGood` the unit was last checked against), `fetched_at` (the file's `fetchedAt` last loaded), `failed_at` (the last attempt failed; cleared by the next success), `parcels_changed_at` (when the unit's parcels last changed), `updated_at` |

- **Same project**: `et_observation.node_id` → `node ON DELETE CASCADE`,
  held to the row's project by `assert_same_project('node_id')`
  (`et_observation_same_project`); covering indexes on every foreign key.
- **RLS**: a project's viewers and above read its rows; a farmer or
  contributor reads their linked units' only (`et_observation_select_farmer`,
  `node_id IN app_farm_nodes(project_id)`); `water_app` holds SELECT and
  nothing else (`catalogue.db.test.ts` `READ_ONLY`).
  `et_observation_load_mark`: owner only (RLS on, no policy, no privilege for
  `water_app`; `OWNER_ONLY`, and `FARMERS_NEVER_READ` for its node column).
- **A unit whose parcels change** (a `farm_parcel` feature inserted, deleted,
  redrawn, turned into or out of a parcel, or moved to another node) loses
  its rows, each a mean over the old parcels (`et_parcels_changed`, AFTER
  triggers on `map_feature`, `SECURITY DEFINER` since the editor holds no
  DELETE on them); a rename doesn't. Both sources' marks get
  `parcels_changed_at = now()` with `last_good` and `fetched_at` cleared, so
  the next pass reads the unit again from the start and a file fetched
  before the change is refused. Both the trigger and the loader lock the
  unit's `node` row first, so neither slips between the other's check and
  write. A unit being deleted takes its rows and marks with it.
- **The worker's functions** (`SECURITY DEFINER`, `water_app` EXECUTE,
  worker only: no user and no API key, 245's `mirror_worker_context`, else
  42501):
  - `app_et_observation_load(source, node_id, dekads[], eta[], valid[],
    area[], mask, files[], etags[], version, fetched_at)`: one unit's pass
    file. Refused (`applied = false`, nothing written) when the node is gone,
    isn't a `farm`, has no `farm_parcel`, or its parcels changed after
    `fetched_at`. Rows are upserted by (unit, source, dekad); a row whose
    values and provenance are unchanged isn't rewritten, a changed one is and
    its `revision` goes up; nothing is deleted (a pass may send only the
    dekads since the newest held). Returns `written` (inserted or changed)
    and `revised` (changed). Bounds (else 23514): a known source and mask;
    arrays of one length, at most 2000 rows; each a dekad's first day from
    2012 to today (UTC), listed once; mean 0–50 mm/day, share 0–1, area over
    0 and under 10¹¹ m², never NaN; each file 1–300 printable characters,
    each ETag null or 1–200 printable characters with no edge spaces (as
    `fileTag` keeps one); the version 1–50 printable characters;
    `fetched_at` not in the future.
  - `app_et_load_marks()` and `app_et_load_mark_write(source, node_id,
    last_good, fetched_at, failed)`: read every mark, and record one: loaded
    (or found already loaded) as of `last_good`, clearing a failure; or
    `failed`, which sets `failed_at` only. `parcels_changed_at` is left as it
    is; a unit that is gone records nothing (`applied = false`).
  - `app_et_units(source)` (281): every unit with a `farm_parcel` polygon,
    in any project, with its polygons as one jsonb array and that source's
    `parcels_changed_at`, at most 5000, by unit id: the tick's wanted list.
  - `app_et_cropland(w, s, e, n)` (281): the default land-cover dataset's
    cropland cells (real before synthetic, then the newest load) in a box of
    at most 1° a side, at most 200 000, with the dataset's label and cell
    size on each row; none when no dataset is loaded. The worker can't read
    `cropland_cell_reference` itself (its policy needs a user).
- **Tests**: `water-use/observed/tick.db.test.ts` (the tick end to end: the
  wanted list from 281's functions, a load, a revision, a refused file
  after a redraw, the marks, the cap); `water-use/observed/observations.security.db.test.ts` (RLS with
  positive controls: a viewer, each farmer's own unit, nothing across
  projects or with no user; refused writes; the worker-only functions and
  the owner-only marks); `water-use/observed/observations.db.test.ts` (the
  upsert and its revision, the refused units, a file older than a parcel
  change, every bound under a skewed TZ, the same-project trigger; a rename
  against a redraw, an added, moved and deleted parcel, a deleted unit; the
  marks); `farms/farmer-privacy.security.db.test.ts` (the sweep seeds each
  unit's rows); `db/cross-project-refs.security.db.test.ts`;
  `catalogue.db.test.ts`.

### Feed days (031_feed_days.sql)

Which days of a series its feed wrote, so a feed replaces only those and
never an uploaded or imported value (#30, [architecture.md § Data
feeds](./architecture.md#data-feeds)). Two columns on `time_series`, and
two more for a reference ET feed's products (292, below):

| Column | Holds |
| --- | --- |
| `feed_id` | The feed that wrote `feed_days`, or `NULL`. Composite foreign key `(project_id, feed_id)` → `data_feed (project_id, id)` (a feed of the same project; `data_feed` gains `UNIQUE (project_id, id)` for it), `ON DELETE SET NULL (feed_id)`; covered by `time_series_feed_idx (project_id, feed_id)` |
| `feed_days` | A `datemultirange` of the days `feed_id` wrote and may replace. Dates, not array offsets, so extending the series backwards moves nothing; a feed writes runs of days, so years of CHIRPS are a range or a few. `CHECK`: only with a `feed_id` |

- **On the series row, not a side table**: every write to a series already
  locks and rewrites the row (`series/merge.ts mergeInto`, `PUT`), so the
  days it takes or releases change in the same statement under the same RLS
  (`time_series_update`, an editor). No new table, policy or grant.
- **Who changes it**: the ingest (`mergeInto` with the feed's id, via
  `feedDays`) writes only empty days and days in `feed_days`, and adds the
  days it wrote. A user's `POST …/series/merge` subtracts the days it sends
  (`releaseDays`); `PUT` sets `feed_id = NULL`. The `time_series_feed_days`
  trigger clears `feed_days` whenever `feed_id` is `NULL`, including when the
  foreign key's `SET NULL` fires on removing the feed. The
  `data_feed_release_days` trigger (`AFTER UPDATE OF target_kind,
  target_name`, as the saving owner under RLS) releases the feed's days in
  its old series when it is re-targeted. A project copy or import writes new
  rows without them.
- **No backfill**: days written before `031` are nobody's, so feeds keep them.
- **An area replacement's swap (296_feed_area_replace)** sets `feed_days`
  to the staged record's span less the days a person wrote or edited (which
  keep their values), and the product days below to the stage's on those
  days (`series/replace.ts replaceFeedRecord`); `hand_days` and the API
  keys' days (`series_key_days`) are kept, unlike a whole replace.
- **Which product wrote each day (292_feed_et0_product_days)**: an
  `agera5_et0` feed writes AgERA5's value or NASA POWER's
  (`feeds/fromMirrorEt0.ts`; its answer's `dayProducts` names each day's),
  and two more `datemultirange` columns record which, for a run's credits
  (`runs/execute.ts` `et0FeedDays`, [data-sources.md § ERA5-Land](./data-sources.md#era5-land-r4-a),
  *Where the credits show*). `feed_agera5_days` and `feed_power_days` are
  subsets of `feed_days` (`CHECK`: only with a `feed_id`): the ingest's
  merge (`mergeSeries` `dayProducts`, `feedProductDays`) records the product
  of every day it writes and forgets the old one of a day it rewrites
  without one; every merge keeps only the days still in `feed_days`; a
  replace clears both, and the `time_series_feed_days` trigger clears them
  with `feed_days`. A feed day in neither was written before 292 (no
  backfill): the credit owes both products for it. Readers intersect with
  `feed_days` anyway, so a stray day can't be credited.
- Tests: `series/merge.test.ts` (the day-run arithmetic, `feedDays` and `feedProductDays`),
  `feeds/feeds.db.test.ts` (user values kept; final replaces preliminary and
  a re-fetch revises; a user's merge or PUT wins afterwards, under skewed
  time zones; removing and re-targeting release; the composite key).

### Reports (023_reports.sql)

Server-side PDFs of the report ([architecture.md § Server-side reports](./architecture.md#server-side-reports)).
A farmer (`019_farmer_role.sql`) ranks below viewer, so every rule below
refuses one.

| Table | Holds |
| --- | --- |
| `render_token` | The headless renderer's way in: `purpose` (`report`, or `pack` since 119), `token_hash` (SHA-256, unique; never the token), `user_id` (the requester), `project_id`, `run_id` (a run of that project; NULL for a pack's token), `against_run_id` (082: an impact report's baseline, any run the issuer can read; `ON DELETE CASCADE`), `pack_id` (119: an issued evidence pack of that project the issuer reads; `ON DELETE CASCADE`; the purpose follows it, and `render_token_target` keeps exactly one target per purpose), `expires_at` (5 minutes after issue, whatever the caller sent: the `render_token_issue` trigger), `created_at`, `redact_allocations` (218, issue #523 G1: the report job sets it to `NOT report.with_volumes`; the render session it opens reads every project as a viewer kept from each registered volume, so the print is at the visibility fixed when the report was queued) |
| `report` | One requested PDF: `project_id`, `run_id` (`ON DELETE SET NULL`: a trimmed run fails a queued report), `job_id` (its `report_render` job, unique, `SET NULL` once purged; the API addresses a report by it), `schedule_id` (null on demand), `requested_by`, `email_to` (user ids, ≤ 50, resolved to current members' addresses at send time), `impact` + `against_run_id` (082: an impact report of the run against a baseline, which may be another project's run the requester can read; `ON DELETE SET NULL` with `impact` kept, so a report whose baseline went fails rather than printing the plain report; fixed at insert), `status` (`queued` → `rendering` → `done`, or `failed` when the production renderer answers with a failure), `pages`, `bytes`, `error` (our own text, ≤ 500), `created_at`, `finished_at` (set exactly when done or failed), `with_volumes` (218, issue #523 G1: printed with each farm's registered volume, set by `report_enqueue`: the requester reads each one, an editor or owner or a viewer with `allocations_viewer_units` on, and a run of the project or the baseline carries one; existing rows true; never for an impact report against another project's baseline, which prints without any volumes. A viewer kept from the volumes is refused its PDF unless they asked for it, and isn't emailed its link). The PDF is at `reports/<project_id>/<id>.pdf` in the bucket: derived, never stored |
| `report_schedule` | `frequency` (`weekly` with `weekday` 1–7, or `monthly` with `month_day` 1–28), `hour` 0–23 in `timezone` (IANA), `enabled`, `acting_user_id` (the editor who last saved it; `SET NULL` when that account goes, then skipped), `created_by`, `created_at`, `updated_at`, `anchor_at` (fires only for times after this; reset when the timing or `enabled` changes), `last_fired_for` (the scheduled time last queued), `last_error` (fixed text: why a due time queued nothing: no runs, the acting user lost the editor role, or an error queuing the report; cleared by the next claim) |
| `report_schedule_recipient` | `(schedule_id, user_id)`: who a schedule's PDF goes to |
| `render_slot` | 353: render requests in flight to the renderer Lambda and those waiting for a slot (architecture.md § Server-side reports, render slots): `target` (`report:<id>`, `pack:<id>` or `applicant_pack:<pack id>`, the key), `seq` (the waiting line's order), `state` (`waiting` or `sent`), `asked_at`, `sent_at`, `expires_at` (10 minutes after the send, or after a waiter's last ask). Owner-only: no grants and no policy; only `app_render_slot_take` / `app_render_slot_free`, from the worker's context (no user). `report.sent_at` (353, `UPDATE` granted with `status`) is when the report's latest request was sent; its answer window counts from it |

- **RLS**:
  - `render_token`: INSERT as yourself for a project you can view (and a
    baseline you can read, or a pack you read that was issued:
    `render_token_issue`, latest definition 119);
    SELECT your own. **Append-only** for `water_app` (the catalogue test lists it):
    consumed only by `app_consume_render_token`.
  - `report`: SELECT for viewers; INSERT for viewers as themselves (the
    `report_enqueue` trigger stamps the requester and a fresh `queued`
    state, and checks the run, job and schedule belong to the project, the
    job being the requester's own `report_render`; and, latest definition
    082, that an impact report's baseline is a run the requester can read,
    under their RLS, and not the run itself); UPDATE of the outcome
    columns only (`status`, `pages`, `bytes`, `error`, `finished_at`, a
    column grant) and only by the requester, which is who the job runs as;
    DELETE by the requester while still a viewer (413_rls_sweep_closes; it
    had checked the requester alone, so one who lost their role could
    delete their old reports with a statement that read no column).
  - `report_schedule`: SELECT for viewers; INSERT / UPDATE / DELETE for
    editors, with the acting user equal to the signed-in user. The
    `report_schedule_stamp` trigger (on `water_app`'s writes) stamps the
    acting user and never lets a direct write set `last_fired_for` or
    `last_error`.
  - `report_schedule_recipient`: SELECT through a visible schedule; writes
    for editors of its project. The `report_schedule_recipient_check`
    trigger refuses anyone who isn't a direct member of the project with
    viewer or above.
  - `job`: the insert policy (latest definition here) lets a viewer queue a
    job of kind `report_render` only; every other kind still needs an editor.
- **`SECURITY DEFINER` helpers** (`water_app` only, revoked from `PUBLIC`):
  - `app_consume_render_token(hash)`: deletes the token (single use) and
    returns its user, project and run (and, 082, the baseline run and its
    project; 119, the pack), or nothing when unknown, used or
    expired; drops tokens expired over a day ago. Pre-auth, like
    `app_consume_email_token`.
  - `app_report_schedules_to_check()`: the enabled schedules with an acting
    user and their timing, for the tick (routing and timing only).
  - `app_claim_report_schedule(id, time)`: true for the first caller only,
    for a time that has come, is after `anchor_at`, and is later than the
    last one claimed.
  - `app_report_schedule_failed(id, reason)`: records a fixed reason.
  - `app_report_render_target(report)`: the project and requester of a
    report still waiting for a render, for the production worker's
    `render-results` messages.
  - `app_purge_reports(age)`: deletes reports older than `age` (≥ 1 day; the
    tick passes 8), returning their ids so a local run can delete the PDFs.
- Indexes cover every foreign key (`render_token` user / project / run /
  baseline / pack, `report` project / run / baseline / schedule / requester, `job_id` by its unique
  constraint, `report_schedule` project / acting user / creator, the
  recipient's user), plus `render_token.expires_at` and `report.created_at`
  for the purges.
- `reports/reports.db.test.ts` checks the token (single use, expiry, scope
  on other projects' and runs' routes, a requester who lost access), the
  report and schedule RLS with positive controls, farmers, the recipients
  rule and the tick, and impact reports' baselines (082: readable by the
  requester, with positive and negative controls, and a deleted or unshared
  baseline failing the render); `reports/render.db.test.ts` renders a real
  PDF into MinIO, an impact report's included.

### Alerts (051_alerts.sql)

Email alerts (roadmap WP-2.13; [api.md § Alerts](./api.md#alerts),
[security.md § Alerts](./security.md#alerts)).

| Table | Holds |
| --- | --- |
| `alert_rule` | What a project alerts on: `kind` (`dam_below`, `ewr_forecast_fail`, `data_stale`, `restriction_published`, `job_dead`, `feed_failing`, `farms_short` (141)), `node_id` (the farm, `dam_below` only; `ON DELETE CASCADE`), `feed_id` (057: the data feed, `data_stale` only; `ON DELETE CASCADE`), `series_id` (141: the series an API key writes, `data_stale` only, never with a `feed_id`; a composite foreign key `(project_id, series_id)` onto `time_series`, `ON DELETE CASCADE`), `threshold` (a per-kind CHECK `alert_rule_threshold`: a dam fraction 0–1, whole days, failures, jobs or farms, 0 for a notice), `enabled`, `created_by` (`SET NULL`), `created_at`, `updated_at`. Unique `(project_id, kind, node_id, feed_id, series_id) NULLS NOT DISTINCT`. Alerts are **opt-in**: no row, or `enabled = false`, and nothing is evaluated or sent. Once dam alerts are on for any farm, a farm added later gets a rule at the threshold last set (`alerts/evaluate.ts` `ensureFarmRules`); once staleness alerts are on for any feed, a feed added later gets a rule at its source's default (`ensureFeedRules`, `SOURCES[source].staleAlertDays`), and a series an API key writes (a `series_key_days` row) gets one at 2 days (`ensureSeriesRules`, 141). Only key-fed series get a rule (a hand-uploaded series is stale by nature, issue #120); once made, it stays with the series even after a person writes over the key's days. 057 turned 051's catchment-wide `data_stale` rules into one per feed **in place**: the old row became the first feed's rule (keeping its events and deliveries, the 180-day history and the export's), and each other feed got a new rule at the same level, switch and creator. A catchment with no feed then kept its row with `feed_id` NULL, its pending choice: it never fires, the rule editor doesn't list it, the API never makes one, and `ensureFeedRules` gives it the first feed added (the one change of feed a rule may make; `migration-057.db.test.ts`) |
| `alert_event` | Each time a rule fired: `rule_id`, `project_id`, `kind` and `node_id` (copied from the rule, for the policies), `state` (`firing` → `cleared`, never back), `value`, `detail` (jsonb ≤ 8 KB: the figures the mail and pages show, from the recipient's scope only), `threshold` (312, issue #670: the rule's level when the event opened, copied by the guard, never changed; the mail and the pages quote it rather than the rule's level now, which a WUA may have edited before the mail went; NULL for an event opened before 312, whose readers fall back to the rule's level, `COALESCE(e.threshold, r.threshold)`), `run_id` (`SET NULL` when the run is trimmed), `opened_at`, `cleared_at` (set exactly when cleared). A partial unique index allows **one firing event per rule**: the hysteresis, in the schema |
| `alert_subscription` | A person's choice: `user_id`, `project_id`, `kind` (the kinds, or `all`: the catchment-wide switch), `node_id` (a farmer's farm for `dam_below`; else NULL), `channel` (`email`; room for WhatsApp/SMS), `mode` (`immediate`, `daily_digest`, `off`; `all` is `immediate` or `off`), `unsubscribe_nonce` (32 random bytes), `unsubscribe_hash` (SHA-256 of the token HMAC(`ALERTS_TOKEN_SECRET`, nonce); unique; NULL until the worker first mails with that nonce), `created_at`, `updated_at`. Unique `(user_id, project_id, kind, node_id) NULLS NOT DISTINCT`. No row means the role's default |
| `alert_delivery` | One email (or digest line) per event and person, ever: primary key `(event_id, user_id)`; `project_id`, `mode` (what they had chosen at fan-out, which since 370 is *not* how it went out: the choice at send time wins, and `via` records that; the name stays, as renaming a column the export and the policies read buys nothing (386 says so in the column's comment); Download my data exports both, `mode` as the choice they had when the alert was queued), `status` (`pending` / `digest` → `sending` → `sent`, `skipped` with a `reason`, or `failed`), `via` (`immediate` or `digest`), `attempts`, `created_at`, `claimed_at` (the daily cap counts these), `locked_until`, `sent_at`. Kept **180 days** (`app_purge_alerts`, from the tick) |
| `alert_feedback` | "Was this useful?" on an alert email (151, issue #74): one row per email a person got, made when the worker builds it (`app_alert_answer_slot`, as the recipient, only for a delivery of theirs being sent). `project_id`, `user_id` (`ON DELETE CASCADE`), `event_id` (the alert, a digest's first line; `SET NULL` when the alert is purged), `kind` (the alert's, or `digest`), `nonce` (32 random bytes), `token_hash` (SHA-256 of the token HMAC(`ALERTS_TOKEN_SECRET`, `"wm-alert-feedback/v1/"` + nonce); unique), `sent_at`, then once answered `useful`, `comment` (1–500 characters, optional) and `answered_at`. Unique `(user_id, event_id)`: a retried mail reuses the row and its link. **Retention**: unanswered 30 days after `sent_at` (the link stops working then), an answer 365 days after `answered_at` (`app_purge_alert_answers`, from the tick). No open or click is ever recorded: a row says only that the email offered the question, which `alert_delivery` already holds |

- **RLS**:
  - `alert_rule`: SELECT for viewers; a farmer the rules on their own farms
    and the `restriction_published` rule; INSERT / UPDATE / DELETE for
    editors. The `alert_rule_check` trigger (141, from 066's) requires a farm
    node and a feed of the same project, stamps the creator, and never lets a
    rule's kind, farm, feed or series change (bar a pending feed-less rule
    getting its feed once); the series' composite foreign key keeps it in
    the rule's project.
  - `alert_event`: SELECT for viewers; a farmer the events on their own farms
    and the restriction-notice events (not an applicant). INSERT and UPDATE
    for editors (the `alert_eval` job's acting user). `water_app` may update
    only `state`, `cleared_at`, `value` and `detail` (a column grant; the
    catalogue test lists it), and `alert_event_guard` refuses reopening a
    cleared event, moving one to another rule, (069) citing another
    project's run, or (312) changing the level it recorded. No DELETE policy.
  - `alert_subscription`: one policy for everything: your own rows, for a
    project you can still open (not as an applicant), and a farmer's
    `node_id` must be one of their farms (`app_farm_nodes`).
  - `alert_delivery`: SELECT your own rows. No write policy: every write is a
    `SECURITY DEFINER` function below.
  - `alert_feedback` (151): SELECT your own rows, and the project's editors
    and owners every row of the project (the route sends them counts and
    comments, never who gave them). `water_app` has SELECT only: the worker
    writes through `app_alert_answer_slot`, the public answer through
    `app_alert_answer(hash, useful, comment)` (no session; nothing for an
    unknown hash, a link over 30 days old, or a person who can no longer
    open the project), the purge through `app_purge_alert_answers()` (the
    worker's own context only).
- **Who gets an alert** (`alert_audience`, a plain SQL function run only
  inside the definer functions, not granted to `water_app`): each member's
  current role on the project, directly or through its team, then the kind's
  default for that role, overridden by their farm-level choice, then their
  kind-level choice; a catchment-wide `all = off` mutes them. Defaults:
  `dam_below` that farm's farmers, editors and owners (viewers opt in);
  `ewr_forecast_fail` and `farms_short` (141) editors and owners (viewers
  opt in; never a farmer: the shortfall counts are the staff-only part of a
  publication); `data_stale` editors and owners; `restriction_published` farmers, viewers and up;
  `job_dead` and `feed_failing` owners (editors opt in). Applicants never.
- **`SECURITY DEFINER` helpers** (`water_app` only, revoked from `PUBLIC`):
  - `app_alert_recipients(project, kind, node)`: verified addresses whose
    mode isn't off, with locale, volume unit, role and mode. Answers an
    editor of the project, or the worker's own context (no user, no API
    key); anyone else gets no rows.
  - `app_alert_my_mode(project, kind, node)`: the signed-in person's own
    effective mode, or NULL when they don't get the kind. The worker asks it
    as the recipient, right before building their mail.
  - `app_alert_fan_out(event)`: one delivery per recipient of an event
    opened within the hour, `pending` or `digest` by their mode; an editor
    of the project only.
  - `app_alert_claim(limit, now, cap, lease)`: claims pending deliveries
    to send (`sending`, leased), one person at a time under an advisory lock,
    turning each past `cap` immediate mails since the last 06:00 in its
    project's time zone (at `now`; `alert_digest_start`, 059_local_day) into
    `digest`; a delivery left `sending` past its lease becomes `failed`,
    never re-sent. First (370, issue #868: the mode at send time wins) it
    moves each `pending` delivery whose recipient now chooses
    `daily_digest` to `digest`, and each `digest` line whose recipient now
    chooses `immediate` to `pending` (claimed in the same call), except a
    line the cap put there (`reason` "over the daily cap"); the rows are
    locked `SKIP LOCKED`, so a row another worker holds waits for the next
    tick. `mode` keeps what they had chosen at fan-out. Since 386 (issue
    #890) only the deliveries whose recipient's own subscription row could
    move them (that kind's row, the farm's first, now `daily_digest` for a
    pending one; now `immediate`, or no row, for a digest line not put
    there by the cap) are read against the audience: a daily choice only
    ever comes from a row, so the rest can't have changed, and a backlog of
    daily lines costs index lookups, not an audience read each tick
    (`alerts/send.db.perf.test.ts`). Someone who switches between the claim
    and the mail being built, within the same tick, gets the mode they had
    at the claim: not re-queued, since the window is one tick's send loop
    and sending it back to `digest` would need a `sending` → `digest` path
    that doesn't spend an attempt.
  - `app_alert_claim_digest(now, people, lines, lease)`: each person's
    first `lines` due digest lines (queued before the latest 06:00 in their
    project's time zone at `now`), for up to `people` people; their due
    lines past that are marked `skipped` ("over the digest limit"), so
    nothing piles up for the next digest. Since 371 (issue #869) the lines
    are ranked by turns across the person's projects (each project's newest,
    then each one's second newest, newest first within a turn) rather than
    newest first overall, so one busy project can't take the whole limit,
    and each claimed row carries `left_out`: how many of that person's lines
    of that project this claim skipped, which the project's digest email
    states (371 dropped and recreated the function for the new result
    column; the first five columns are unchanged). 386 (issue #883) adds
    `catchments_left_out`, the same on every line of a person: how many of
    their projects kept no line at all (more projects with due lines than
    `lines`), which each of their digests states; and before ranking it
    skips, with the sender's reasons, the due lines whose recipient no
    longer gets the alert, turned it off, or whose rule is off, so those
    take no place in the limit and neither count includes them. 051 took the boundary itself
    (06:00 SAST for every project); 059 moved it to each project's zone.
    357 claims each person under a transaction-scoped advisory *try* lock
    (`'alert_digest:' || user_id`), taken before any of their lines is read:
    a person another worker is claiming right now is left to it, so two
    workers claiming at once can't each take part of one person's lines
    (`FOR UPDATE SKIP LOCKED` alone let their scans interleave and split
    them into two digests), and never wait for each other.
  - `alert_digest_start(at, zone)` (059, internal: no grant to water_app):
    the latest 06:00 in `zone` at or before `at`.
  - `app_alert_finish(event, user, status, reason)`: `sent`, `skipped`,
    `failed`, or `retry` (back to pending or digest, failed after 3 tries).
  - `app_alert_skip_all(reason)`: the kill switch: every pending or digest
    delivery becomes `skipped`.
  - `app_purge_alerts(age)`: deliveries older than `age` (≥ 30 days; the tick
    passes 180), and events cleared that long ago.
  - `app_alert_unsubscribe(hash)`: turns off the subscription with that token
    hash, and returns its kind, project name and farm name; nothing when no
    row has the hash, or its person no longer has access to the project (or,
    a farmer, to that farm). Pre-auth, like `app_consume_email_token`.
  - `app_alert_schedule(project, gap, limit)`: queues an `alert_eval` for one
    project, or for up to `limit` projects with an enabled `data_stale`,
    `feed_failing`, `job_dead` or (287) `ewr_forecast_fail` rule (its
    forecast goes out of date with the calendar, not with a run) and none
    queued or made in the last
    `gap`, as the first of: a rule's creator, a feed's acting user, the
    longest-standing owner, who is an editor or owner now.
  - `app_mail_suppress(email, reason, sent_at)` (057): SES reported a
    permanent bounce or a complaint for the address. Sets the person's
    `app_user.mail_suppressed_at` / `mail_suppressed_reason` (unless already
    set, or the event is about a mail sent before their `mail_resumed_at`:
    stale) and skips their waiting deliveries. `app_alert_recipients` (057,
    from its 051 definition) leaves a suppressed address out, and the worker
    skips a delivery already made for one. A person clears their own flag
    (`POST /me/alerts/resume`, which stamps `mail_resumed_at`); `app_user`
    has no RLS, so the route updates only the session's own row.
  - Every claim, finish, skip, schedule and suppress function refuses a
    signed-in or API-key context (`alert_worker_context`): only the worker
    runs them.
- Indexes cover every foreign key: the rule's unique index (project), node,
  feed and creator; the event's rule, project (with state: the firing counts),
  node and run; the subscription's unique index (user), project and node;
  the delivery's primary key (event), user (with `claimed_at`: the cap) and
  project; plus the open deliveries by status and every delivery by
  `created_at` for the purge.
- `alerts/alerts.db.test.ts` checks the recipients (a farmer only for their
  own farm, a removed member gets nothing, each with a positive control),
  subscriptions (own rows, a farmer only for their farm), one delivery per
  event and person, the unsubscribe token (valid, tampered, replayed after
  a re-enable, expired with a membership, the one-click form post), the
  daily cap and the digest, the kill switch, re-arming after recovery, the
  restriction notice in the reader's language, and the scheduled checks.
  `alerts/suppression.db.test.ts` checks a bounce or complaint pausing
  alerts (recipients, waiting and already-claimed deliveries, each with a
  positive control), the stale-event rule and turning mail back on.

The DB-backed test suite (`pnpm test:backend:db`, database `water_test`) checks
these rules as `water_app`: that non-members see nothing, that role
boundaries hold, that the last owner can't be removed, and that cross-project
ids are rejected.

## Migrations

- Files: `backend/migrations/NNN_description.sql`, applied in filename
  (string) order. The runner (`backend/scripts/migrate.ts`, shared by
  `pnpm dev:db:migrate`, the dev server, the test and e2e setups and the
  migrate Lambda) records each applied file in `schema_migrations` with a
  sha256 of its contents, and runs each file in its own transaction.
- **Forward-only is enforced.** Before applying anything, the runner refuses
  (a non-zero exit, or a failed deploy) and names the file when an applied
  file's contents changed, an applied file at or below the release's highest
  file is missing (deleted or renamed), or a pending file sorts before the latest applied one (two branches took
  numbers out of order: renumber the late one after the latest), or two
  files share a number (two branches each took the next free one; each
  passes its own CI, so the rule is the runner's, and
  `scripts/migrate.test.ts` checks the checked-in files on every PR's
  merge ref: renumber the later one after the highest). An applied name
  that sorts after the highest file is a newer release's migration (a
  rollback deploy runs older code against a newer schema): it is skipped
  with a `skipping N applied migration(s) newer than …` log line, not
  refused ([deployment.md § Rollback](./deployment.md#rollback)). Rows
  recorded before checksums existed get theirs from the current file on the
  first run, and are held to it from then on. The `checksum` column is added
  by the runner's own bootstrap (it creates `schema_migrations`), not by a
  numbered migration, since it has to exist before any numbered file can be
  checked. Production has run every migration, so none is edited any more,
  `001` included (production's runner would refuse the changed checksum). The
  test and e2e setups rebuild their schema from scratch every run; a dev
  database refuses an edited file, and `pnpm dev:db:reset` rebuilds it (this checkout's
  dev database only). Each checkout migrates its own dev database (`water`, or a
  worktree's `water_w<tag>`; [run-locally.md](./run-locally.md)), so a
  branch's migration never reaches the main checkout's before it merges
  under its final number. `pnpm check:migrations` fails a branch that edits
  an applied file, comments included: one whose contents differ from the
  newest `backend@*` release (or, for a file no release has shipped, from
  `origin/main`), so a file put back as released passes even while `main`
  still has the edit (039 was edited in #570 and would have stopped the next
  backend release's migrate step). Production recovery: [deployment.md § Migration
  integrity](./deployment.md#migration-integrity).
- **A migration takes its number when it merges.** Take the next free
  number after the highest on `origin/main`, and never reserve one ahead
  of time for planned work: two branches that each took a number can merge
  in the other order, and every database that applied the later file first
  (each dev database, a worktree's, production) then refuses the earlier
  one until it is renumbered. `pnpm check:migrations`
  (`scripts/guards/check_migration_order.mjs`) fails when a file the branch
  adds sorts before, or shares a number with, the highest on `origin/main`,
  and prints the `git mv` that fixes it; CI runs it on every PR's merge ref
  and on every push to `main`, against that commit's first parent (the
  base's tip, or the previous `main`). CI reads the parent from the commit
  itself, since its clone is shallow and the job's fetch of the release tags
  can leave `HEAD^1` unresolvable (a release cut on the next commit while
  the run starts); when the base, the change or the release truly can't be
  read, the guard exits 2 with the checked-out commit, whether the clone is
  shallow, the event and the fix. Branch protection doesn't re-run a PR's
  checks when `main` moves, so before merging a PR that adds a migration,
  merge `origin/main` into it (or rerun its CI) if another migration has
  landed since. Renumbering also means updating the places that cite the
  file name (`git grep <old name>`). A dev database that already applied
  the later file can take the late one by hand only when the two are
  independent; otherwise `pnpm dev:db:reset`.
- **Timeouts.** Each migration's transaction runs with `lock_timeout = 5s`
  (so it fails instead of queueing behind live traffic, with every later
  query queued behind it) and `statement_timeout = 240s` (under the migrate
  Lambda's 300 s, so a runaway statement fails cleanly). A migration that
  genuinely needs longer says so in a comment line, which the checksum then
  covers: `-- migrate: statement_timeout = 900s` or
  `-- migrate: lock_timeout = 30s` (`0` = no limit). Past ~280 s, raise the
  migrate Lambda's `timeout` in `infra/lambda.tf` in the same change, or
  split the work (expand/contract, batched backfills).
- Run as `water` (`MIGRATION_DATABASE_URL`), never as `water_app`.
- After the files, the runner syncs the `language` table from the engine's
  language table (insert only; [Languages](#languages-080_languagesql)).
- Every new table that holds project data needs a `project_id`, RLS enabled,
  the viewer/editor policies, same-project triggers for any foreign keys to
  `node`/`crop`, and grants to `water_app`. The `/safe-migration` command walks
  through this.
- Prefer **expand/contract**: add the new column or table and backfill it, ship
  code that uses it, and drop the old one in a later migration. The running
  code and the schema must be compatible during a deploy.
- When changing a SQL function or policy, start from its **latest**
  definition (it may have been redefined in a later migration than the one
  that created it). `DROP POLICY` needs the exact policy name.
- Every SQL function pins `search_path`, and every foreign key has a covering
  index. Catalogue tests guard both.
- Production: a migrate Lambda applies migrations as the owner role before the
  new API code goes live (see [deployment.md](./deployment.md)).
