# Allocations: registered volumes vs modelled use

Roadmap [WP-3.10](./roadmap/step-3-licensing.md#wp-310-water-use-allocations-warms-vs-modelled-use),
planned-work row **Water-use licences / allocations**, issue #45 ("No
registered/licensed volume per water user (WARMS)"). This page covers
storing the volumes, importing them, comparing them with a run's modelled
use (the first slice), and, from the second (issue #72, engine 1.18.0),
licence conditions, the project's comparison band and the **allocation
mode** that caps a run at the volumes or scales it to them. What is still to
build is at the end.

This is not legal advice, and the app never decides whether a use is lawful.
It stores what an authorisation says and puts the model's abstraction beside
it. Every screen says **modelled use** and **registered volume**, and every
modelled number carries "modelled, not metered".

## What is stored

One **allocation** is one volume per year, for one water source, held under
one authorisation, for a farm or other water user (a `farm` or `user` node):

| Field | Meaning |
| --- | --- |
| Authorisation | `registration` (WARMS, GN R1352 of 1999), `licence` (s40), `general_authorisation` (s39, e.g. GN 538), `schedule_1` (Schedule 1 permissible use, s22(1)(a)(i); 136), `existing_lawful_use_claimed` (s32, claimed or registered, not verified; 136), `existing_lawful_use` (s32, verified under s35). A registration is not an entitlement and doesn't confirm lawfulness; only s35 verification does ([DWS verification guide](https://www.dws.gov.za/WAR/documents/VerificationGuideDec06.pdf), issue #281) |
| Purpose | `irrigation`, `domestic`, `livestock`, `industry`, `mining`, `municipal`, `other` |
| Water source | `surface` or `groundwater` |
| Water use | the NWA s21 water use (142, issue #72): `21a` taking water (the default) or `21b` storing water. A `21b` row is a dam's registered storage only: volume 0, a storage, surface water; it is never compared, capped or scaled as a take (engine 1.59.0) |
| Volume | m³ per year, ≥ 0 (0 on a `21b` row) |
| Storage | registered storage (s21b), m³; optional on a take, required on a `21b` row. A WARMS "Dam capacity" column reads as it |
| Irrigated area | the area the authorisation registers for irrigation, ha (244); optional, and on a take (`21a`) only. A record of what the authorisation says: the model never reads it (a unit's irrigated area in a run is its planted crop areas), so changing it leaves the latest run current. The Allocations page sets it beside the run's planted area ([Per unit, all three](#per-unit-all-three)) |
| Valid from / to | inclusive ISO dates; either may be open |
| Registration number, property | used to match the row to a node, and shown in the list |
| Registered user | the holder's name; see [Who sees what](#who-sees-what) |
| Reference | free text: the letter, the extract, a note |
| Source | the imported file (name and SHA-256), or none when typed in by hand |
| Months | licence condition (103): the calendar months the use may happen in; none = none stated |
| Maximum rate | licence condition (103): the most it may take at once, m³/s; optional |
| Conditions | licence conditions in words (103), up to 20, e.g. "No abstraction below 0.2 m³/s at the weir" |

Licence conditions are recorded and shown (the list sums them up in one
line, "Oct–Mar only · at most 0.05 m³/s · 2 conditions"). The months and
the maximum rate bind only a scenario run whose allocation mode is **cap**, never the baseline (issue #507; engine 1.37.0,
[model.md §2.12a](./model.md#212a-allocations-and-full-allocation-runs-engine--1180-issue-72)):
the unit takes nothing of that source in a month outside the months of use,
and at most the rate × 86 400 m³ a day. The comparison and a full-allocation
run don't read them, and the conditions in words are never applied.

A cap run says which limit held use back (engine 1.40.0): per unit, source
and water year, the days the source took all the room it had and the unit
still went short, split into days the year's volume was used up, days at
the maximum rate and days outside the months of use, beside the years the
volume was used up (`RunSummary.allocations` `limitBound` and `capReached`,
[model.md § Which limit bound](./model.md#212a-allocations-and-full-allocation-runs-engine--1180-issue-72)).
The Allocations page shows it under the picked unit's water years ("The cap
held use back on 80 days in 1 water year: 80 with the volume used up. The
registered volume was used up in 2021/22."), and the run's summary CSV has
an *Allocation cap by water year* table. When a licence states conditions,
the run also stores what is left of the year's volume each day
(`allocation_left_surface` / `allocation_left_groundwater`) beside the day's
room. A run before 1.40.0 has the years the volume was used up only; run the
model again for the days. Both come from the whole run, a forecast tail
included, while the comparison reads the record only (issue #51); the page
says so for a forecast run.

A farm may have several allocations (a registration and a later licence;
surface and groundwater). The comparison adds up every allocation in force for
the farm and source on each day.

Tables and policies: [data-model.md § Allocations](./data-model.md#allocations-038_allocationssql-103_allocation_conditionssql).

## Importing

WARMS has no public API; a CMA or DWS sends an extract. Importing one needs
its reference: **how you obtained this extract** (the DWS or CMA letter or
terms; 162, operator agreement 3A.1(d)). No published DWS terms for WARMS
extracts were found, so the app records the client's; stricter terms win
over the app's defaults. Extract layouts vary,
so the importer finds columns **by their heading** through an alias table
(`backend/src/allocations/parse.ts`, `HEADER_ALIASES`): "Registration
Number", "Registered Volume (m3/a)", "Resource Type", "Water Use Sector" and
so on, or the app's own template headings (`registration_no`, `farm`,
`holder`, `authorisation`, `purpose`, `water_source`, `volume_m3_year`,
`storage_m3`, `valid_from`, `valid_to`, `reference`, `property_ref`, the
licence conditions `months` (numbers or names, ranges over the new year:
`Oct-Mar`), `max_rate_m3s` and `conditions`, separated by `|`, and
`water_use`, `21a` or `21b`, blank = a take, and `irrigated_area_ha`). The
template is downloadable from the Allocations page's Import sheet. The aliases are **pending a real
extract** from the client (followups.md): a column the importer doesn't know
is listed as "not read", never guessed.

- **File.** CSV, comma- or semicolon-separated, UTF-8 (the import sheet
  reads a file that isn't UTF-8 as Windows-1252, the code page Excel saves a
  CSV in, and UTF-16 by its BOM: `decodeTextFile` in `lib/files/decode.ts`), at most 2 MB, 5 000
  rows and 200 columns. Quoted fields, doubled quotes and line breaks inside
  quotes are read. The delimiter is the one an Excel `sep=;` or `sep=,`
  first line names (that line isn't the header), else read from the header,
  the first line that isn't blank (`detectDelimiter`). XLSX is not read yet:
  save the sheet as CSV.
- **Numbers.** A `;` file reads a comma as the decimal mark and a point as a
  thousands separator; a `,` file the other way round. A thousands
  separator, or a space, must group the digits in threes (`1,500`,
  `12 000`, `1.500,5`), so the other locale's decimal (`"1,5"` in a `,`
  file, `1.5` in a `;` file) is a row error that says so, never read as 15
  or 1 500 (`parseNumber`, `allocations/parse.ts`). In a `,` file a cell with
  a comma in it is quoted (`"1,500"`), as a spreadsheet saves it.
- **One row per s21 water use** (issue #72). WARMS registers water per
  water use, per property: a 21(a) row's registered volume is a take per
  year, but a 21(b) row's is the dam's storage. So each row is read by its
  **water-use code** (a column headed "Water use", "s21", "Water use code"
  …: "21(a)", "21a", "s21 a", "Section 21(a)", "a", "taking water"; "21(b)"
  …, "storing water") and the volume by its **unit and frequency** (a "Unit"
  column such as `m3/a`, `Ml/a`, `ML per annum`, `kl/a`, or a unit and a
  separate "Frequency" column; a megalitre is 1 000 m³; with neither column,
  m³ a year as the volume heading says). A 21(b) row is stored as storage
  only (its volume cell, or the storage column, as the storage; volume 0;
  surface water when the source is blank). These rows are **refused, not
  guessed**: no code, a code naming two uses ("21(a)(b)"), another s21 use
  (21(c) to 21(k): not a take or a storage the app compares), a blank or
  unreadable unit (a lower-case "ml" too: millilitres as written), a unit
  and frequency that disagree, a take per month, day or second (the app
  won't guess how they add up to a year), a 21(b) row with two different
  storages, with none, or on groundwater. A WARMS extract **without** a
  water-use column is refused whole: its storage rows can't be told from
  its takes. The template has its own volume and storage columns, so there
  a blank or missing `water_use` is a take.
- **Irrigated area** (244): a column headed "Irrigated area (ha)",
  "Irrigation area", "Area under irrigation (ha)", "Registered irrigated
  area" or the template's `irrigated_area_ha`, in hectares. Only a heading
  that says irrigated is read: a bare "Area (ha)" isn't, since in a WARMS
  extract it may be the property's extent, and it is listed as not read, as
  is a heading in another unit ("Area (m2)"). Numbers read as the volume's do. On a 21(b) storage row an area is a
  row problem, not dropped: WARMS states it on the take, and on the dam's row
  it would be counted twice.
- **Refused files.** A heading that looks like an **ID number, passport,
  phone, cell, fax or email** column refuses the whole file, before anything
  is stored (POPIA minimisation, [security.md](./security.md)). A cell in the
  holder, reference, property or farm column that is a 13-digit number is a
  row problem ("looks like an ID number"). Hand entry (**+ Add volume**, **Change**) refuses the
  same in the holder, reference, property or a condition (400), so an ID
  number reaches the database neither way (`parse.ts` `idNumberProblem`).
- **Row problems** (listed per row; those rows are not imported): an unknown
  authorisation or water source, a missing volume, a volume or storage that
  isn't a number ≥ 0, a date that isn't a real `YYYY-MM-DD` (or `YYYY/MM/DD`)
  from year 1 (the database's date has no year 0000, so hand entry refuses
  it too, with a 400; the engine's `isIsoDate`), valid
  from after valid to, no registration number, property or farm to match by,
  more cells than the header (a delimiter inside an unquoted cell: `1,500`
  in a comma file would read as a volume of 1 and a storage of 500, so the
  cell needs double quotes, `"1,500"`).
  A WARMS extract without an authorisation column is read as registrations;
  the template must say.
- **Authorisation words** (`parseAuthorisation`, issue #281): "existing",
  "ELU", "existing lawful use", "s32" or "claimed" / "unverified" ELU read as
  `existing_lawful_use_claimed`; only an explicit "verified" (ELU) or "s35"
  reads as `existing_lawful_use` (verified). "Schedule 1", "Sch 1" or
  "permissible use" read as `schedule_1`, never as a general authorisation
  ("GA", "s39"). Migration 136 moved imported rows stored as verified before
  this to the claimed value, since the cell's words weren't kept; rows typed
  in by hand keep what was picked.
- **Matching** a row to a node, in order: an earlier allocation with the same
  registration number, then the same property, then a farm or water user
  whose **name** equals the row's farm (or property). Every one of these
  compares the same way, ignoring case, the ends and repeated spaces
  (`parse.ts` `matchKey`), and so does the preview's **already in project**
  note on a row whose registration number the project holds (outside the
  demo users), so "SYN  001" is matched and marked as "syn 001" alike. Two
  nodes with the same name match neither. The rest are
  "not matched"; the preview lists rows with problems first, then unmatched
  rows, each with a farm picker. The synthetic extract
  (`backend/src/allocations/fixtures/warms-synthetic.csv`) matches 9 of 10
  rows by name (acceptance: ≥ 90 %).
- **Commit.** The server keeps no preview: the commit sends the file again
  with the manual matches, re-parses it and stores the valid rows with the
  file's name and SHA-256 (`allocation_source`). The same file (same hash)
  can't be imported twice into a project. **Remove this import** deletes the
  file record and every row it brought.
- **The sheet after a close.** Closing the import sheet drops the file and
  its preview but keeps what the file is (WARMS extract or CSV) and the
  reference, so a retry after a refused file needn't retype them (a choice,
  issue #670). The page's success notice ("Imported 9 rows from …") stays
  only until the next action ([ui.md § Allocations](./ui.md#allocations-taballocations)).
- **CSV injection.** Cells are stored as text as they came (a holder of
  `=HYPERLINK(…)` is kept verbatim); the CSV export prefixes any cell that
  starts with `= + - @` (or a tab or CR) with `'`, as every export does
  (`backend/src/export/csv.ts textCell`).

Hand entry (**+ Add volume** in the page header: volume, storage, irrigated
area, water use, dates, registration, property, holder and licence
conditions), edits (including
matching a row to a farm, **Change** on a row) and deletes are on the
Allocations page for editors; the page's layout is in
[ui.md § Allocations](./ui.md#allocations-taballocations).

## The comparison

For a run, per farm or water user, per water source and per **water year**
(October–September), engine `compareAllocations`
([model.md §2.12](./model.md#212-allocations-modelled-use-vs-registered-volume-roadmap-wp-310)):

- **Modelled use**: the run's daily `supplied` series summed over the days of
  the water year inside the run. Groundwater is the `groundwater_used` series
  (boreholes, [model.md §2.7d](./model.md#27d-groundwater-abstraction-and-stream-depletion-engine--0230-roadmap-wp-134-audit-n5));
  surface water is supplied minus groundwater. Supply includes what the farm
  takes from its own dam. Groundwater pumped **into** a farm dam (a
  dam-target borehole, WP-3.9, `groundwater_to_dam`) counts as groundwater use
  on the day it is pumped, so the groundwater side of a water year equals the
  run's groundwater use table (to the crop + into the dam). Water pumped into
  the dam and later supplied from it is also in `supplied`; drawing it back
  out isn't a new surface take (in WARMS the groundwater take and the storage
  are separate registered uses), so the surface side nets it out: each water
  year, surface water = supplied − groundwater − MIN(pumped into the dam, drawn
  from the dam), where the dam draw is supplied less groundwater to the crop
  and the river water in it (the river pump, `river_abstraction`; river
  off-take water used directly, `offtake_used`; the unit's river
  abstractions, `river_take@<key>`). 10 000 m³ pumped into a dam and
  40 000 m³ drawn from it read 30 000 m³ surface + 10 000 m³ groundwater,
  not 40 000 + 10 000. Water pumped before 1 October and drawn after it is
  not netted. The rule and its reasoning are in
  [model.md §2.12](./model.md#212-allocations-modelled-use-vs-registered-volume-roadmap-wp-310);
  pending the hydrologist's confirmation.
- **A dam beside the river is measured at the intake** (engine ≥ 1.82.0,
  issue #513): the client's hydrologist answered on 2026-10-10 that the
  licences state the volume taken at the river intake (s21(a)) and the
  dam's volume (s21(b)). For a farm whose dam fills from River to dam or a
  top-up off-take and takes none of the upstream river flow
  (`pctUpstreamToDam` 0), the surface side is the take at the intake: River
  to dam + the top-up off-take water into the dam + the river water used
  directly (the river pump, off-take water used, the unit's river
  abstractions) + water a dam on the river gave it, less the same day's
  spill, at most that day's diversion (`intake_take`). Draws from the dam
  aren't counted again; the page shows them beside the take ("taken at the
  intake; drawn from the dam …, not added"). Water another unit gets from
  such a dam (a dam rule, a remote share) was counted at its intake, so it's
  netted against that unit's dam draw like groundwater pumped into the dam
  (`received_at_intake`). Dams on the river keep the rule above. It is the
  comparison's only: no other series of the run changes, and a cap scenario
  still limits the draws. The spill netting is pending the hydrologist
  (issue #90 R5-2). **Older runs** (no `intake_take`, any engine before
  1.82.0) are compared by the draws; a 1.79.0–1.81.0 run's stored
  `diverted_loss` (the superseded provisional rule: the diverted water the
  dam lost counted on top of the draws) is ignored. Run the model again for
  the take at the intake
  ([model.md §2.12](./model.md#212-allocations-modelled-use-vs-registered-volume-roadmap-wp-310)).
- **Water pumped out of the catchment** (engine ≥ 1.88.0, decided by the
  operator 2026-10-12, [engine-audit.md X1](./engine-audit.md)): what a
  unit's dam rules send out of the catchment (a transfer rule with no
  destination unit, its `transfer_rule@<id>` series) is that unit's surface
  use under its licence, as the licence impact board counts it. On a dam on
  the river it is a dam draw: added to the surface use, and netted with the
  other draws against groundwater pumped into the dam. On a dam beside the
  river it was counted at the intake when diverted, so it isn't added again
  (it is in the dam draw shown beside the take). A cap scenario limits it to
  the unit's surface room, shared pro rata between the unit's rules out
  ([model.md §2.12a](./model.md)). The backend picks those rules from each
  run's stored inputs, so a run from engine 1.86.0 or 1.87.0 reads the same
  way.
- **Dam losses on the river** (engine ≥ 1.83.0, issue #507 item 7): for a
  farm whose dam is on the river, each water year's surface row also shows
  the dam's evaporation plus the seepage that doesn't return ("dam losses
  …, not counted"), so the dam's whole impact on the river is visible. They
  are never counted against the licensed volume, judged or capped: storing
  water is its own water use (s21(b)), separate from taking it (s21(a)).
  Display only; the water balance doesn't change. A dam beside the river
  shows none, since its take at the intake already includes what the dam
  later loses
  ([model.md §2.12](./model.md#212-allocations-modelled-use-vs-registered-volume-roadmap-wp-310)).
- **Registered volume**: each allocation's volume × the days it is valid in
  that part of the year ÷ the days in the water year (365 or 366). A run that
  covers only part of a water year compares that part with the prorated
  volume, marked **part**, and isn't counted in the summary. A forecast
  run (WP-2.12) is compared on its record only, the days before its
  forecast (issue #51), so its last water year may end as a part year.
- **Status**, with the project's band, ±10 % unless set (Allocations ›
  Comparison band, moved from Settings in issue #521, `settings.allocationTolerance`; left empty, the field keeps the saved band and says so, issue #670; pending the
  hydrologist; `?tolerance=` on the API overrides it for one request):
  *above registered* (modelled > registered × 1.1),
  *within band*, *below registered* (< × 0.9), *no registered volume*
  (modelled use with nothing in force), *no use, none registered*. The
  band is written as set, up to two decimals (±12.5 %, never rounded to
  ±13 %), and a year outside it states its difference with as many decimals
  as it takes to read past the band (10.4 % above a ±10 % band, never
  "10 % above, outside the ±10 % band"; `bandText`, `statusSentence`).
- **Storage**: the sum of the farm's registered storage (21(b) rows and
  storage stated on a take), the most in force on any one of the run's
  days, so a dam registered again during the run (a renewal, a raised wall)
  counts once (engine ≥ 1.123.3, `mostInForce`; before, every row
  the run overlapped was summed; not an erratum, since the figure is worked
  out when the tab is read, so every run shows the corrected one), beside
  the dam capacity the run modelled, with
  the difference (capacity − registered) and a status banded like a year's
  use (issue #72): *over* is a dam larger than the storage registered for
  it, *under* a smaller one, *unregistered* a dam with none registered. The
  page says it in words. Arithmetic only: whether filling the dam is also a
  s21(a) take is the hydrologist's question (issue #90). A 21(b) row is
  never part of the registered volume a year's use is compared with.
- **Irrigated area**: the sum of the irrigated areas stated on the unit's
  takes in force, the most on any one of the run's days (a take renewed
  during the run counts once, engine ≥ 1.123.3; like the storage, a row that
  lapsed before the run or starts after it isn't counted; a 21(b) row has
  none) beside the crop areas the run planted on the unit (its stored
  inputs' `cropAreas`, m² → ha: every crop the engine models is irrigated),
  with the difference (planted − registered) and a status banded like a
  year's use: *over* is more planted than registered, *under* less,
  *unregistered* planted with none registered (engine
  `allocations/area.ts`, `withIrrigatedAreas`). The Allocations route adds
  it to each unit of the comparison; `compareAllocations` and `runModel`
  never compute it, so no run's summary carries it and `ENGINE_VERSION`
  doesn't move. The model still never reads a registered area.
- Allocations not matched to a node, or matched to a node the run doesn't
  have, are counted and named, not compared.

### Per unit, all three

The operator asked (2026-11-03) for each unit's registered figures added up
over its registered users and set against the model, on one table:
**Registered against the run, per hydrological unit**
(`AllocationUnitTotals.svelte`, under **Registered volumes**, the units to
look into first leading, the first eight until **Show all**;
`unitMeasures` in `frontend/src/lib/components/allocations/allocations.ts`).
Per unit, three pairs:

| Measure | Registered | The run's |
| --- | --- | --- |
| Irrigated area (ha) | Σ irrigated area on its takes in force (above) | its planted crop areas |
| Water use (m³ a year) | the mean whole water year's registered volume, surface and groundwater added | the mean whole water year's modelled use, both sources added (the comparison's means; a run with no whole water year has none) |
| Dam (m³) | its registered storage (the storage line above) | the dam capacity it modelled |

Each run-side figure carries its status against the project's band, in that
measure's words (*More than registered*, *Within band*, *Less than
registered*, *None registered*; the dam *Larger* / *Smaller than
registered*, *No dam*), and the **Catchment total** row adds each measure up
over the units and judges the sums the same way (a total with no dam
anywhere in the run reads *No dam*). A unit with nothing in any measure is
left out; volumes not matched to a unit of the run are in no total. It is
the same reader's data as the per-unit comparison, so the same people see
it ([Who sees what](#who-sees-what)).

### Registered users by hydrological unit

The operator asked (2026-11-05, again after #717's per-unit table, which
sets each unit against a run) for a table of the registered users
themselves, with what each is registered for, added up per unit: the
**Registered users by hydrological unit** table on the Allocations page
(`AllocationRegisteredUsers.svelte`, `registeredUsers.ts`). It reads no run,
so it shows before the model has run.

| Farm no. | Registered user | Hydrological unit | Registered irrigated area (ha) | Registered farm dam capacity (m³) | Registered water use (m³/a) |
| --- | --- | --- | --- | --- | --- |

- **One row per registered user per farm**: the allocations with the same
  unit, property (the *Farm no.*, the allocation's `property_ref`; WARMS
  states a farm as "123/456", farm number and portion) and holder name
  (case and spacing ignored), added up.
- **The rules are the comparison's**, read on one day, today, as a viewer's
  totals per water source are. Today is the project's calendar day in its
  time zone (058; `projects/freshness.ts` `projectToday`, the backend's
  `localDate` with `project.time_zone`), not the viewer's device's, so a
  consultant abroad sees what the API counts. A row counts while `valid_from ≤ today ≤
  valid_to` (either open); the water use is its takes' (21a) volumes,
  surface and groundwater added; the irrigated area the areas its takes
  state; the dam capacity its registered storage, 21b rows and the storage
  stated on a take. A figure no row states reads "–", never 0. Rows not in
  force today are counted under the table and in no figure.
- **Grouped by unit** (by name, as the page's lists are), each group ending
  in its **subtotal**; volumes not matched to a unit are the last group,
  **Not matched to a unit**; the **Catchment total** adds up every group,
  the not-matched one included.
- **Who sees what** is the list's: the table is offered wherever each volume
  is (not to a viewer who sees totals only), and the **Registered user**
  column only to a reader who may see names (`canSeeHolders`); without it
  the rows are per unit and farm number.
- **Download this table (CSV)** writes its rows, subtotals and total
  (`registeredUsersCsv`, cells defused against spreadsheet formulas).
- The map below it shades the units by these subtotals with no run ([The
  map](#the-map), *What is registered*).

### Demo registered users

So the table and map can be shown on a project before a WARMS extract
arrives (the operator's own project in production included), an editor can
press **Load demo registered users** (`POST /projects/:id/allocations/demo`,
[api.md § Allocations](./api.md#allocations)): two or three invented
registered users on every farm and water user of the current model, named
from `DEMO_FARMERS` (`backend/src/allocations/demoFarmers.ts`, each
"… (invented)", the list the example seeds use), with invented farm numbers
(`123/456`) and figures from the unit's own inputs (`demo.ts`): an irrigated
area ≈ its planted crop area × 0.8–1.15 and a volume ≈ that area × 6 000–9 000
m³/ha a year (a farm with no crops a volume only; a water user's volume from
its demand), and a farm with a dam its capacity × 0.85–1.1 as storage, about
60 % on a 21b row of its first user and the rest on the second user's take.
The factors are drawn from a generator seeded by the project's id, so a
project's demo reads the same each time, and no figure is anyone's.

- **Marked for removal**: the rows are one `allocation_source` of kind
  `demo` (315). **Remove demo users** (`DELETE …/allocations/demo`) deletes
  that source and, by its cascade, exactly its rows and names; nothing
  typed in or imported (`demo.db.test.ts`). Loading again replaces the demo,
  never duplicates it.
- While a demo is loaded the table says *Demo registered users (invented)
  are shown*, with **Remove demo users** for editors; it isn't listed with
  the imported files, and an import never matches a row by a demo row's
  registration or farm number.
- The rows are allocations like any other (they reach a run's inputs and the
  comparison, so the latest run reads out of date), and the History records
  `allocation.demo_loaded` and `allocation.demo_removed` by counts, never a
  name.

### The allocation mode (engine ≥ 1.18.0)

`settings.allocationMode` decides what the volumes do to a run
([model.md §2.12a](./model.md#212a-allocations-and-full-allocation-runs-engine--1180-issue-72)).

**Licence data never drives the baseline** (the operator's principle,
issue #507, 2026-10-10). The baseline's abstractions come from the
hydrologist's inputs only: crops and areas, demand objects, pump and
diversion capacities, boreholes. Registered and licensed volumes, their
months of use and maximum rates are used only in separate outputs: this
comparison (modelled use against the licensed volume) and the storage
comparison (dam capacity against the licensed dam volume). So a project's
own settings are always **Compare only**: the comparison shows
the mode without a choice, `PATCH /projects/:id` refuses another one (400,
[api.md](./api.md)), and a project file, a copy or a restore of an older
revision or run comes in comparing only, with a note in the History
revision's reason. 213 moved every stored project that capped or fully
allocated to compare only, recorded on its History
([data-model.md](./data-model.md)); runs made before keep the mode they ran
with. **Cap** and **full allocation** stay in the engine for **scenarios**:
"what if use were capped at the licences" or "what if every licence were
taken in full" is a scenario that sets `allocationMode`
(`settings.set allocationMode`, Change a setting › Allocation mode,
[scenarios.md](./scenarios.md)), never the baseline. A guard test holds a
compare-only run bit-identical with and without volumes
(`packages/engine/src/allocations/baseline.test.ts`). The full authorised use
impact base of an application's evidence report runs its own full-allocation
pair beside the baseline (licensing build item 8), a separate analysis too.
So does a cumulative assessment against existing authorised use (WP-3.10,
295): the assessor may pick a full-allocation scenario run of the same
baseline as its **background**, which the job assesses the applications on
as a second table labelled *Existing authorised use (full allocation)*,
beside the baseline's and never in its place; without one the assessment is
the baseline's alone. A reader kept from the volumes reads that table's EWR
days and Reserve months only, as below
([scenarios.md § Against existing authorised
use](./scenarios.md#against-existing-authorised-use-a-background-at-full-allocation)).

- **Compare only** (the baseline's mode, and the default): nothing; every run
  with volumes carries the comparison's whole-year figures in its summary.
- **Cap use at the registered volume** (a scenario's): each unit's surface-water use and
  groundwater use per water year stay within its volumes. The budget is the
  whole year's volume, so a unit may take it early; its boreholes cover what
  a capped surface can't, within the groundwater volume. A source with no
  volume isn't capped, and nor is a day on which none of a unit's volumes
  of that source is in force (before its first licence starts, after its
  last ends, or between two): the use on those days doesn't count against
  the year's volume, which is prorated to the licences' days (a licence
  from 1 September caps September at 30/365 of it; engine ≥ 1.70.0, #90 Q24,
  provisional: before, a year with none in force was capped at 0 and a
  licence's first year from 1 October). A demand-sized river off-take into a
  capped unit takes only the demand its cap still allows (engine ≥ 1.70.0,
  #90 Q28). What a cap does is visible: the run warns about the units it
  leaves alone and, in one warning, the units and days no licence was in
  force on (check the licence dates), and the Allocations tab says the run
  was capped. Both answers are provisional, pending the hydrologist
  ([model.md §2.12a](./model.md#212a-allocations-and-full-allocation-runs-engine--1180-issue-72), §2.6a).
- **Full allocation** (a scenario's): each unit's demand is scaled, year by year, to ask
  for exactly its volumes, keeping its seasonal shape: the river if every
  registered or licensed volume were taken in full (a registration is not an
  entitlement), the background of a cumulative
  assessment (WP-3.11). A demand
  level (an outlook's, a sweep's, a scenario's `demand.scale`, the
  abstraction sensitivity case) applies after the scaling, so 80 % asks for
  80 % of the volumes (engine ≥ 1.70.0, [model.md §2.12a](./model.md)). A
  water year with no licence in force keeps the unit's modelled demand, and
  a level applies to that (engine ≥ 1.70.0, #90 Q24, provisional; before,
  such a year was scaled to 0); the run warns, naming the units and years.

A scenario can also set, replace or remove a volume for one run
(`allocation.set` / `allocation.remove`, engine ≥ 1.35.0, [scenarios.md §
Registered volumes](./scenarios.md)): "what if this licence were for 200 000
m³ a year" under the cap, or the applicant's requested volume in a
full-allocation background. The op carries only what a run reads (no
holder, registration number or property); a volume on the applicant's own
unit is their proposal, one on another's a baseline assumption.

Since every run's input carries the volumes (never the names), a stored run
replays with the volumes it ran on, a change to a volume makes the latest run
out of date, and comparing two runs lists the volumes that changed.

### In the evidence report

The licensing evidence report ([ui.md § Evidence report](./ui.md#evidence-report),
[design/evidence-report.md](./design/evidence-report.md)) carries the
comparison as **§ 5 Registered water use** and one fixed page-1 row,
*Registered vs modelled use* (issue #71; `EvidenceReport.allocations`,
report version `evidence-2`). The persona licence applicant asked for
existing lawful use beside the application's numbers.

- **Page 1's board against full authorised use** (`evidence-14`, licensing
  build item 8; [evidence-pack.md § Both impact bases](./evidence-pack.md#both-impact-bases)):
  the baseline and the application run again with every holder at their
  registered volume, and the volume it held them to is printed by how it is
  held (`authorisation`: licence and verified existing lawful use as
  entitlements, the rest not), totals only: no holder, registration
  number or unit is named. Editors, owners, the authority and the PDF read
  the full mix (engine `authorisedMix`). Since `evidence-17` (issue #523
  G1) a folded mix is kept beside it (`mixFolded`, `foldedMix`) and served
  to a viewer kept from each volume in its place: a water source held by
  fewer than 5 registered users is left out whole (so the total is the sum
  of the per-source totals that viewer already reads), a way of holding
  held by 5 or more is a line, the others are pooled in one *Other ways of
  holding* line when 5 or more hold them and otherwise merged into the
  smallest line that isn't an entitlement (*…, with the ways of holding too
  few hold to show*), so no difference gives them; how many users were left
  out is said only at 5 or more, else only that some were (holders counted
  as `app_allocation_volumes` counts them, by the keys frozen with the
  baseline run, `app_run_allocation_holders`, 219). Since `evidence-19` (issue #523 G2) both mixes count each
  volume by how it was held **as at the baseline run** (its authorisation frozen with the run, 226), not the
  allocation row as it is when the board is built. Since `evidence-18` (issue #523 H/J) the folded mix is frozen, and
  served, as each line's whole-percent share of the lines' sum (largest
  remainder, adding up to 100), with no m³ and no total: the mix sums every
  row of the baseline whatever its dates, while that viewer's live totals
  are of the rows in force today, so an m³ total beside them gave the rows
  out of force (often one holder's) by subtraction, and a kind's line beside
  the per-source totals formed the margins of a source × kind table. An
  `evidence-17` board's or pack's folded m³ is served as its shares
  (`mixShares`). A board built before `evidence-17` has no folded mix: such
  a viewer reads it without one. The mix reads the allocations'
  rows when an editor runs the pair (a later change shows only when it is
  run again).
- **Each run's own volumes, not today's.** The backend
  (`backend/src/allocations/runUse.ts`, `runAllocationComparison`) runs
  `compareAllocations` over the run's stored series, the allocations stored
  in its input and the run's own `allocationTolerance`, record days only. A
  volume added after a run doesn't reach its report; the Allocations tab
  (the project's volumes and band now) can differ for an older run. Both
  read the same series through `runUseNodes`, so a run's figures agree.
- **What § 5 shows**: per farm or water user with a volume in either run and
  per water source with one, every water year of both runs (registered
  volume, modelled use, how they compare), the whole years above, within
  and below the band, the mean volumes, the allocation mode each run ran
  with (`RunSummary.allocations.mode`) and the volumes on no unit (counted,
  not compared). Units are matched across the runs by node id, as § 4
  matches them; a unit only one run has is marked. A part year is marked
  per run and counted only in a run it is whole in; when the runs used
  different bands, the row, the flag and § 5 name both. The over/under-use
  chart plots each whole year at modelled ÷ registered, with a screen-reader
  description counting the whole years above the band per run. The
  Allocations tab draws the same chart (`allocations/UsePlot.svelte`) for the
  run it compares, with the project's band now ([ui.md § Allocations](./ui.md#allocations-taballocations)).
- **How the surface use was measured** (report version `evidence-16`, issue
  #516): a dam beside the river's surface rows read "taken at the intake;
  drawn from the dam N, not added" per run (`measuredAtA` / `B`,
  `damDrawA` / `B`), and a dam on the river's read "dam losses N, not
  counted" (`damLossesA` / `B`, issue #507 item 7), the same words as the
  Allocations page. A total of other units carries neither; a pack drafted
  before `evidence-16` has no such fields and shows no such words.
- **What the cap held back** (report version `evidence-6`): a run made with
  the cap cites, per unit and water source it caps, the water years its use
  reached the registered volume and the days the licence limit held use
  back, split into volume used up, maximum rate and outside the months of
  use (`capA` / `capB`, copied from the run's `RunSummary.allocations`, the
  same words as the Allocations page). A source the run doesn't cap reads
  "Not capped"; the table is left out when neither run is a cap run, and a
  pack drafted before `evidence-6` has none.
- **The page-1 row** sums the whole unit-years above the band over units and
  sources, baseline and application, with the run's own difference and no
  band (the ensemble doesn't carry it). It is a fixed row (G6): when the
  runs carry no volumes, or none on a unit of theirs, or cover no whole
  water year, it prints *Not assessed* and why, and the "expect questions"
  list names it.
- **A flag** under *Read these first* (caution) when the reported run (the
  application, or the baseline for baseline evidence) is above a volume in a
  whole year: each unit and source, with the baseline's count beside the
  application's, at most five, then a count.
- **No names.** A run's stored allocations never carry the holder's name or
  the registration number, so neither does the report, whoever reads it
  (viewers and up). An issued evidence pack (WP-3.14) freezes this document.
- **Only the applicant's own units, one by one** (report version
  `evidence-15`, decision D3). Every other unit is one *Other registered
  users (n units)* total per water source and water year (the volumes and
  use summed, judged against the band as a whole), left out when fewer than
  5 registered users hold that source (5 units before `evidence-18`); the
  section says how many units were left out. Since `evidence-18` (issue #523
  G) each water year's registered volume in the total is given only when the
  rows in force that year on those units are held by 5 or more registered
  users: otherwise it reads "not shown", its status isn't judged (counted as
  *not shown*), the mean registered volume leaves it out, and the modelled
  use stays. Before, the gate counted units over every date, so with
  staggered `valid_from` / `valid_to` a year's total could be one holder's
  volume. Baseline
  evidence has no applicant, so every unit is in the totals, and since
  `evidence-17` (issue #523 G1) so is every unit of a team scenario: its
  own units are an editor's choice, not an applicant's farms
  (`identity.application.origin`). The page-1 row
  still counts unit-years over the band unit by unit (`unitYears`, counts
  only), and the flag names the applicant's units or the total. To a viewer
  kept from each volume both count the applicant's own units only, and the
  row reads "Not shown" when there are none, as a team scenario's and
  baseline evidence have; a pack PDF whose row counts other units' years is
  refused to that viewer (#523 G1c, [Who sees what](#who-sees-what)). The
  project's editors see every unit on the Allocations tab. A run's
  allocations carry no holder, so the backend hands the report each one's
  holder key as frozen when the run was stored
  (`EvidenceRunInput.allocationHolders`, from `app_run_allocation_holders`,
  219, the same for every reader, whatever was deleted since; a row no
  living holder had, such as one a scenario op adds, shares one key). The
  gate is also the dominance rule: no year's total is shown where one
  holder has more than 80 % of it, or two more than 90 % (provisional,
  #92). A viewer kept from each volume reads these totals with no
  registered m³ and no status or count against the band, only their
  modelled use (#523 K/L/M and round 6,
  [Who sees what](#who-sees-what)).

### What the comparison is not

- Not a finding. The model's supply is what the calibrated model would take
  with the demand it was given, not a meter reading. A registered volume can
  be missing, out of date or held by someone else.
- Not the whole entitlement picture: the Reserve, other users' priority and
  licence conditions (`months`, rates) aren't applied here; only a cap run
  applies them (above).
- Pending the hydrologist: the ±10 % band, and counting supply from the
  farm's own dam as abstraction (the WP says so; a hydrologist may want dam
  filling, s21b, compared with storage instead, issue #90).

### The map

**What is registered** (2026-11-05): the map needs no run to shade the
units. With no run, or one with nothing to compare, and with **Show › What
is registered** (`mapShade=registered`) beside a run, each unit is shaded
by what its registered users in force today register for the measure picked
(water use, irrigated area or dam capacity): the [Registered users
table](#registered-users-by-hydrological-unit)'s subtotals, on a five-step
sequential scale from 0 to a round number at or above the largest unit,
with a key of each step's range and count, a unit with nothing registered
outlined only, and each unit's figure as its label (`registeredMap.ts`). The
compared-to-run shading below is unchanged.

The Allocations tab's **On the map** (issue #510, from the #507 Q&A) draws
the comparison: each hydrological unit's area shaded by how its modelled use
in the compared run (the baseline the user picks) stands against its
registered volume, or, picked under **Shade by** (2026-11-03,
`mapMeasure=area|storage` in the URL), how the crop areas the run planted
stand against its registered irrigated area, or the dam the run modelled
against its registered storage ([Per unit, all three](#per-unit-all-three)).
It is the separate output the operator's rule asks for:
registered and licensed volumes never drive the baseline, they are only
compared with it (#507 § Principle). The map only reads the run and the
volumes; no engine behaviour changes.

- **The figures** are the comparison's own (`compareAllocations`, above), so
  the map can't disagree with the table: a unit's surface use is what the
  comparison counts for it (for a dam beside the river, the take at the
  intake once #509's intake series lands; the map reads whatever the
  comparison computes and repeats no rule of its own).
- **Measure**: *Water use* (the default, below), *Irrigated area* (r =
  planted ÷ registered irrigated area) or *Dam capacity* (r = the dam in the
  run ÷ registered storage; a registered storage on a unit with no dam in
  the run reads 0 %). The bands are the same; the key and every label use
  that measure's words (*Less planted than registered*, *A smaller dam than
  registered* …, `MEASURE_BAND_LABEL` in `useMap.ts`). The area and the dam
  are the run's inputs, so the period and the water source below apply to
  the water use only.
- **Period**: the mean over the run's whole water years by default (the
  comparison's means), or one whole water year picked. Part years are
  never offered, as in the comparison's summary.
- **Water source**: surface water (the default: licences are per source),
  groundwater, or both together (the unit's total use ÷ its total
  registered volume). The source and the period are in the page's URL
  (`mapSource=`, `mapYear=`), so a reload keeps them.
- **Bands**, r = modelled use ÷ registered volume (engine
  `allocations/useBand.ts`, shared with the example seed so both hold the
  same edges; r is rounded to 10⁻⁶ first, so a volume equal to the use reads
  as 1.00):

  | Band | Rule | Drawn |
  | --- | --- | --- |
  | Using less than registered | r < 1.00 | green |
  | The same, up to 10 % more | 1.00 ≤ r ≤ 1.10 | orange |
  | 10–50 % more | 1.10 < r ≤ 1.50 | light red |
  | More than 50 % more | r > 1.50 | bright red |
  | Use, but no registered volume | registered 0, use > 0 | grey, hatched |
  | No use, nothing registered | | no fill, outline only |

  They are fixed for the map and apart from the comparison's ±10 % status
  (`settings.allocationTolerance`), which also calls 0.90–1.00 *within
  band*; the key says so.
- **Not colour alone** (WCAG 1.4.1): each unit carries its % of registered
  ("132 %") as a button over its area, named with its figures (a dam beside
  the river's surface use says "taken at the intake", engine ≥ 1.82.0; so
  does the Map tab's use-against-allocation label), and the key
  lists the bands in words with how many units are in each. Each label's
  text is at least 4.5:1 on its band's colour in light and dark
  (`useMap.test.ts`).
- **Unit shapes** are the Map tab's: a `farm_parcel` linked to the unit
  ([maps.md § Hydrological units layer](./maps.md#hydrological-units-layer)),
  a unit with several drawn as all of them, its label in the largest. A unit
  with no area is listed under the map with its band, so none goes missing;
  an area linked to a unit the run doesn't have is a dashed outline, named
  under the map.
- **Every unit's figures** are listed under the key for the measure picked
  (registered, the run's, the share and the band, in the order to look into
  them; a unit with no area on the map is marked so), so the shading is
  readable as numbers too.
- **Clicking a unit** opens its comparison row above (`unit=`): use,
  registered, % and every water year.
- **Who sees it**: whoever sees the per-unit comparison ([Who sees
  what](#who-sees-what)): owners and editors, and viewers only while **What
  viewers see** is on; a viewer who sees totals isn't offered it. Farmers,
  share links and packs don't get it. No holder's name is on it.
- **No new route**: the page reads the comparison it already has
  (`GET …/runs/:runId/allocations`) and the Map tab's features (`GET
  …/map/features`, viewer and up).
- **The example**: `pnpm seed:examples` seeds *Example · Licence comparison
  map* (`backend/scripts/examples/licenceMap.ts`), eight invented units whose
  volumes are set from the baseline's own use ÷ a target ratio, and their
  irrigated areas and storage from the planted area and the dam ÷ targets of
  their own, each held by two or three invented registered users, so every
  band is on screen for each measure whatever the engine's numbers
  ([run-locally.md § Example catchments](./run-locally.md#example-catchments)).

## Who sees what

Decision D3, provisional position (pre-counsel research, 2026-10-01; the
reasoning is in [security.md § Allocations](./security.md#allocations-popia-minimisation-038_allocationssql)):

| Reader | Volumes, numbers, dates | Registered user's name | Writes |
| --- | --- | --- | --- |
| A member acting for the responsible authority (a confirmed delegate, 229) | all, with how each is held (licence, verified existing lawful use, unverified registration, general authorisation, Schedule 1), **always** (#523 G6) | all, **always** | yes (an editor) |
| Owner, editor | all | all | yes |
| Viewer | only when an owner switches **What viewers see** on (`project.allocations_viewer_units`, 162); otherwise today's total per water source (volume and storage in force today, the catchment's day in the project's time zone, not UTC's) at 5 or more registered users in force, none holding more than 80 % of it nor two more than 90 % (provisional, #92); a run's use by water year and the evidence report's totals of other units as modelled use only, never a registered m³ nor a status per year (#523 G–O, round 6, provisional, #92), with at most one judgement for a whole run whose rows are today's total's all through it, at the run's own band; nothing by year for a cap or full-allocation run, whose use is the volume | none | no |
| Farmer | their linked farms' allocations only (RLS); the farm view shows their own farm's totals | their own only (not shown on the farm view) | no |
| Share links, pack links, the verify page | none (any later total at 5 or more holders, never per unit) | none | no |
| An issued evidence pack | the applicant's own units; the rest as totals at 5 or more units (`evidence-15`), at 5 or more registered users in force each water year with the dominance rule (`evidence-18`); a viewer kept from each volume reads the totals' modelled use only, and page 1's unit-years over the band for the applicant's own units only (#523 G1c), and gets no PDF that prints more; an applicant's own pack view has no § 5 | none | no |
| Not a member | nothing | nothing | no |

**The authority always reads them (#523 G6, the licensing assessor's
review of D3).** The members acting for the responsible authority (confirmed
delegates, [evidence-pack.md § The responsible
authority](./evidence-pack.md#the-responsible-authority)) read every
allocation's registered volume, storage, dates and registration number, how
it is held (`authorisation`: licence, verified existing lawful use,
unverified registration, general authorisation, Schedule 1), and the
registered user's name, whatever the project's viewer settings: cumulative
assessment under the National Water Act s27(1)(a) and s29 can't be done
without them. Today every delegate is an editor, and editors read them
anyway; the guarantee is that this no longer rests on that. One place decides
who reads what, the database's `app_user_reads_allocation_units` and
`app_user_reads_allocation_holders` (231), whose first line is the
authority's clause; the policies (`allocation_select`,
`allocation_holder_select`), the History's subjects, a report's
`with_volumes`, who its link is emailed to, and every API check
(`allocationUnitsHidden`, the Allocations route's `unitsHidden` and
`canSeeHolders`) read those, never a role of their own. A change to who reads
what goes there and keeps that first line; `authority-reads.db.test.ts` fails
otherwise. The packs, share links and the verify page are unchanged: they
name no one, whoever reads them. A report PDF queued without volumes (218)
prints without them for every reader, the authority's included; it asks for
its own.

The switch is off by default, for viewers can be outside the organisation
(an NGO posting public-participation comments). The Allocations tab tells
an owner to switch it on only if every viewer works for, or was appointed
by, the organisation. With it off, no route hands a viewer a copy of the
volumes ([api.md § Allocations](./api.md#allocations)). Nor a series
worked out from one (issue #523 finding I): no allocation series on any
run, and of a cap or full-allocation scenario run only its EWR verdicts
and counts (days and months the EWR is not met, assurance rates), no
series, volume, unit figure or use total, the withheld parts named
([api.md § Runs](./api.md#runs)); on every report the licence-impact boards
give their verdicts without the waterfall
([security.md § Allocations](./security.md#allocations-popia-minimisation-038_allocationssql)).

Names live in their own table (`allocation_holder`) so RLS, not the API,
hides them. Farmers are refused the allocations routes (like every viewer
route). The Network's Demands grid ([ui.md § Demands
grid](./ui.md#demands-grid)) reads the same list, so it shows each unit's
volume in force beside its demands only to whoever the list gives per-unit
volumes, and a viewer a note otherwise. A farmer's farm view shows **Your registered water** (issue #72,
`FarmView.registered`): the farm's own surface and groundwater volumes a
year and registered storage in force today (Schedule 1 permissible use left
out: it isn't registered with DWS), summed, read under their RLS,
beside the season's modelled supply and the modelled dam, with "A
registered volume is not an entitlement, and it doesn't say whether a use is
lawful". No holder name, registration number or property, and nothing about
another farm. This isn't blocked by D3, which is about other people's names
and volumes; the farmer's own figures are theirs (and already in their
data-subject export). The history records registration numbers and
counts, never names; a viewer reads the allocation events without the
registration number and volume until an owner switches **What viewers see**
on (`app_audit_subject`, 190), as they read the rows themselves. The same
viewer reads the decision log's record of a publication of a cap or
full-allocation run (published before 213) without its per-farm figures,
which rest on each farm's volume, as the farm previews and outlook of such
a run are withheld; the History says how many farms it covered (365,
issue #523 finding I; security.md § Allocations).

The catchment's series follow the same two limits for share links and
applicants (232_small_catchments, issue #523 G8, provisional, #92): the
use's series and volumes (the outflow, the observed flow, the EWR
shortfall, a link's or a pack's volume rows) show only at 5 or more farm
holders and when no one holder takes more than 80 % of the run's modelled
supply (farms and other water users alike, 235), nor two more than 90 %
(`app_run_use_shown`, one rule with the
registered totals' `totalShown`). Natural flow and the EWR show always, and
so does a **published DWS gauge record**: an outlet flow record a DWS feed
wrote whole is DWS's own publication, shown at any holder count; a private
logger isn't ([security.md § Share links](./security.md#share-links)).

**A copy of the project** (`POST /projects/:id/copy`,
`backend/src/projects/copyAllocations.ts`) takes the registered volumes
the copier can read in the original, so who sees what never widens through
a copy. The rows and the import files behind them are copied under new ids,
each row matched to the copy's node. The names come across only if the
copier could read them (an owner or editor, or the authority's delegate),
so a viewer's copy has the volumes without the names. The owners' **What
viewers see** choice comes across too, recorded in the copy's history. An
import file is copied only with a row of it, and its importer isn't carried
over. The holder keys are the copy's own (its salt, 219). What points at a
run (each run's frozen holder keys, its comparison) stays behind with the
runs, which don't copy.

## Still to build (WP-3.10)

Tracked in [followups.md § Allocations](./followups.md#allocations-wp-310):

- XLSX import and a column-mapping step for extracts whose headings the alias
  table doesn't know (waits on a real WARMS extract).
- Allocation figures on share views: totals only, at 5 or more holders (the
  share links' `k` rule), never a unit name beside a volume, never a name
  (D3, narrowed from "volumes public, names hidden": per-farm volumes aren't
  anonymous). Share views show none today.
- Whether filling a dam is also a s21(a) take, and how the cap counts water
  drawn from a dam that boreholes filled (pending the hydrologist, issue
  #90). Dam capacity against registered storage is built (above).
- The issued pack (WP-3.14) freezes § 5 once it lands.
