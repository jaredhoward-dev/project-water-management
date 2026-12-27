# verify/ — an independent cross-check of the engine

A second implementation of the model's daily chain, in Python, written
**only from the documentation**, run beside the engine's public `runModel` on
the same inputs, day by day and column by column. The engine's own checks
(model.md §6 Verification) show the model agrees with itself; the Excel audit
workbook shows one farm's formulas recompute in someone else's tool; this
shows that what the docs say the model does is what the engine does, across
whole networks.

The operator decided (2026-09-30, docs/followups.md § Verification) to
rebuild `verify/` this way rather than delete it. The earlier plan transcribed
the b023 workbook's formulas, which the engine deliberately no longer follows
(engine-audit.md), so it was dropped; its formula dumper moved to
`scripts/wbt-import/dumpwb.py`.

## The independence rule

`model.py` was written from `docs/model.md`, `docs/engine-audit.md`,
`docs/data-model.md` and the public shape of the input and output
(`packages/engine/src/project.ts`, for the JSON field names only). Nothing
else under `packages/engine/src` was read while writing it, and a change to
it must keep to that. Where the docs don't say enough to write a step, that
is a documentation finding: settle it from `runModel`'s outputs on a small
input (a probe, `probes.py`), fix the doc to say what the engine does, and
add the probe. Never read the engine's code to find out.

`run_engine.ts` is the other side: it calls `runModel` and writes what it
returns. It imports the engine by path and the example catchments from
`backend/scripts/examples/`, and runs with the backend's `tsx`.

## Files

| File | What |
| --- | --- |
| `model.py` | The Python model (stdlib only). `run(input)` returns the daily series, the allocation summary's run-dependent rows and coverage counts; `unsupported(input)` lists what an input uses beyond phases 1 and 2a, per-unit rain and rainfall stations; `Refused` is a run the docs say is refused |
| `run_engine.ts` | `run <in> <out> …` runs `runModel` on each input; `examples <dir>` writes the three example catchments' inputs (`pnpm seed:examples`' data, without the automatic fit) |
| `generate.py` | This harness's own seeded random-network generator (stdlib `random`; not the engine's fuzz generator, which is never read). Synthetic data only. `dense=True` puts every phase-2a feature in most networks (each in about a third otherwise) |
| `probes.py` | Hand-built inputs, each pinning a point the docs left open (§ Findings), and a few coverage probes for rules the random networks rarely reach |
| `diff.py` | Runs both sides on the examples, the probes, N random and dense networks and the named regression networks (`REGRESSIONS`: a seed a wider sample found the two sides apart on) and prints, per column, the largest absolute and relative difference, the known differences and a coverage count |
| `test_verify.py` | The guard: agreement, the mutation self-test, the generator's scope and the harness's own structure (`Structure`, no engine run) |
| `mutants.py` | The mutation self-test's mutants (`MUTANTS`), apart so `test_verify.py` and `diff.py --mutants` both read them without importing each other |

## Running it

```bash
pnpm test:verify                                   # the guard: ~11 min locally on 4 workers (examples, probes, 12 random + 12 dense networks, 407 mutants)
VERIFY_TEST_RANDOM=200 VERIFY_TEST_DENSE=200 pnpm test:verify   # what CI runs: agreement on 200 of each
VERIFY_SHARD=2/5 pnpm test:verify                  # one of CI's 5 shards: every 5th mutant from the 2nd (shard 1 also runs the agreement sweep)
python3 verify/diff.py --random 100 --dense 100 --seed 1000     # the report; --keep DIR keeps the inputs and outputs, --verbose lists engine-only series
python3 verify/diff.py --no-examples --probes apan-daily --random 10 --dense 10 --workers 2   # a targeted run: the probes named by these substrings and a few networks
python3 verify/diff.py --no-examples --probes apan-daily --random 12 --dense 12 --mutants "A-pan"   # a targeted self-test: only the mutants whose description contains the text
python3 verify/diff.py --no-examples --probes regress-dense-3021 --random 0   # one named regression network alone (seconds)
(cd verify && python3 -m unittest test_verify.Structure)   # the harness's own structure, no engine run (seconds)
```

A change to one feature needs only the targeted runs above (its probes, a
dozen random and dense networks, its own mutants); the whole guard is CI's
job (`--probes ''` keeps no probe).

**Named regression networks.** A disagreement found on a seed outside CI's
sweep (seeds 1–200 of each kind) is kept as a named case in `diff.py`'s
`REGRESSIONS` (`regress-<kind>-<seed>`, e.g. `regress-dense-3021`), so the
agreement test reaches it on every run without widening the sweep: one case
each, about a second, in shard 1 only. Its input is kept as a file
(`regressions/<kind>-<seed>.json`, the network the seed drew when it was
found, synthetic like every generated one), since a new generator feature
moves what a seed draws: write it with the entry. The mutation self-test leaves them
out (a rule gets its own probe and mutant instead), so they add nothing to
the mutants' time. `--probes` filters them by name like the probes.

**The structure tests** (`test_verify.Structure`) need no engine run, so
they can be run alone: every named regression is one of the cases
`build_cases` makes (`diff.regression_inputs`), under its name, in scope
and left out of the mutants' cases (`diff.is_mutant_case`); every kept
input still has the shape it was kept for, read from the file and from
`model.py`'s run of it (`REGRESSION_SHAPES`: dense 3021's farm uses its
surface volume up exactly and is held back on 179 volume days; dense 144's
gauge ends inside its second, given-factor period two days past the
forecast, and the run ends with the forecast), and its content hash, so a
regenerated file fails with what to check (a new entry in `REGRESSIONS`
needs a shape and a hash there); every mutant
has a description of its own and edits that each match `model.py` exactly
once; every coverage count the sweep asserts (`COVERAGE_KEYS`) is one
`model.py` writes; and every probe is in scope. Until 2026-12-25 the first
of these sat inside the agreement sweep, and the others failed only when
the sweep or a mutant's shard reached them.

It needs Python 3.14 and the repo's `pnpm install` (for `tsx`); no database,
no network. CI runs it as the `verify` job (`.github/workflows/ci.yml`), in
5 shards.

**Where the time goes, and the workers.** Nearly all of it is Python: each
case is `model.py`'s run plus `diff.compare` over every column and day
(about half each; 0.1–2 s a case), while the engine runs all ~90 default
cases in one tsx process in about 5 s. The mutation self-test is the bulk:
407 mutants, each running the cases in order until its first disagreement
(about a third of them on average), about 35 min on one core, against about
3 min for the agreement sweep of 200 + 200 networks. So the engine runs,
the agreement sweep and the mutants run on `VERIFY_WORKERS` processes
(default the cores, at most 4, so a shared laptop keeps the rest; `diff.py
--workers N`): the sweep and the engine split the cases, the self-test the
mutants. Every case is a fixed seed and the results are merged in case
order, so the worker count changes no result (`test_workers_do_not_change_the_result`
checks one against two). Progress is a flushed line per batch of 25 cases
or mutants (`agreement: random 50/200 ok, 1m12s`, `mutants: 75/189 run, 75
caught, 3m29s`), so a long run shows it is alive and where it is.
`VERIFY_SHARD=k/K` (default `1/1`) splits the mutants K ways: shard k runs
every K-th mutant from the k-th on the same cases, and only shard 1 runs the
agreement sweep (its coverage check needs every case). CI's 5 shards
together run each mutant once. A shard's time grows with every probe and
mutant and varies about twofold between runners, so the job gains a shard
when the slowest nears 15 minutes of its 25-minute limit (3 until
2026-12-25).

## What phase 1 covers

The core daily chain, with every setting of it the generator varies:

- **Rain used** (§2.4, §2.4b–d, §2.10a): catchment rain, else CHIRPS × the
  calendar-month bias factor (monthly or `'none'`; the fit's minimum sample,
  pooled fallback and 0.25–4 clamp; the low-vs-CHIRPS years, the flagged zero
  runs and the missing periods left out of it), else forecast rain; zero-rain
  runs (the wet-season 60-day rule, the plain 180-day rule, `'missing'` /
  `'asRecorded'`, listed missing periods as dates or water years; engine ≥
  1.81.0, a flagged day kept dry where CHIRPS reads at most the fill
  threshold `fillAboveChirpsMm`);
  multi-day accumulations (detection, `'spread'` / `'asRecorded'`, and their
  days left out of the fit; engine ≥ 1.70.0, a blank or listed-missing stretch
  of more than 7 days ending the run, and a reading straight after one set
  aside); the run window from the rain record or the
  simulation settings; the demand threshold.
- **GR4J** (§2.4a): the production and routing stores, both unit
  hydrographs, the exchange (X2 ≠ 0), the warm-up cycling the historical days
  only, PE from the pan coefficient × A-pan or a monthly PE row, and under a
  monthly row a daily reference ET series (`evap_et0_mm`, engine ≥ 1.104.0,
  issue #604 R5-E) as it stands on the days it has a value ≥ 0 (probes
  `daily-et0-monthly-pe`, `daily-et0-pan-pe`, `daily-et0-zero-row`).
- **Crop demand** (§2.3): gross demand from A-pan × crop factor (28.25-day
  February), effective rain (annual or monthly fraction) through the
  soil-water store, D = F ÷ e with the plantings' efficiencies combined as
  the weighted harmonic mean (N1). Engine 1.72.0's irrigation systems: the
  project's table (absent = the SABI defaults, or edited with rows of the
  project's own), a crop's default system and a unit's own system per
  planting, resolved in that order, a system the table lacks skipped for the
  next, then a pre-1.72.0 crop's own efficiency, else the unit's (the
  generator's `add_irrigation_systems`, its own random stream).
- **Return flow** (§2.3, engine ≥ 1.71.0): r as a share of the water
  supplied, T = r × G, capped at 1 − e at the unit's combined efficiency e
  (the losses), a demand object's own return share on its part.
- **Dams** (§2.7, §2.7a): the power-law area (and the unknown-area estimate),
  rain on the dam, evaporation (single or monthly lake factor, the b > 1
  limiter), seepage and its return share, the minimum operating level, spill,
  sub-m³ dams, farms without a dam.
- **Routing** (§2.5, §2.7): each unit's own runoff (Per unit, the only
  flow generation method from engine 1.109.0, issue #658: `model.py` runs
  absent, null and the retired `catchment` settings as `perUnit`, keeping the
  rest; the area, hi/lo and manual flow shares are retired too, and the
  generator no longer sets them), the farm balance K … V in network order,
  gauges.
- **Transfers** (§2.6): priorities, one rate or monthly rates, daily caps,
  the receiver's room (its dam's own gains and losses, its demand) shared pro
  rata, and the source's water in bands at each rule's reserve; a dam rule
  out of the catchment (toNodeId null, engine 1.86.0) runs as any rule with
  no receiver (probe `transfer-out-of-catchment`, and a fifth of the random networks);
  from engine 1.88.0 its source's surface use, so under a cap the rules out
  of one source share its surface room pro rata as an outside receiver of
  their own and the volume counts against the year's volume
  ([engine-audit.md X1](../docs/engine-audit.md), probe
  `transfer-out-of-catchment-cap`), and a river abstraction beside the dam
  shares only the room its rules out left (probe
  `transfer-out-of-catchment-cap-river`).
- **EWR** (§2.7, §2.7b): Y, Z, AA and AB; the outlet and gauge EWR sites
  (`ewrSite` on or off); the attribution with J_int, Σ A + N = D, the charge
  as the largest share, its irrigation part and the binding site.
- **Refusals**: no evaporation (`GR4J_NO_PET`), no catchment area. (Flow
  shares over 1 can't happen from engine 1.105.0: the natural MAR shares add
  up to 1.)

Every one of the engine's daily series for these is compared, except the
observed-flow and rain-diagnostic series (`observed_flow`, `rain_chirps`,
`rain_source`, `rain_catchment_missing`, `rain_catchment_spread`), which are
inputs echoed or labels rather than model results. Summaries (curtailment,
compliance grids, assurance, the water account) are not compared: they are
reductions of these series, which the engine's own checks recompute.

## What phase 2a covers

Added on engine 1.53.0 (tracking issue #259), each written from its
docs/model.md section, in about a third of the random networks and most of
the dense ones:

- **Boreholes** (§2.7d): the node's combined capacity and individual
  boreholes, their modes (`primary`, `supplemental`, `emergency` and the
  combined `drought` rule, each below its level), the dam target (primary
  and emergency only on a day the dam is drawn for demand, supplemental for
  the dam's shortfall, dead storage first), annual caps reset on 1 October,
  and stream depletion (its lag store and the depletion the river can't pay
  carried as a deficit); modes and targets on a node without a dam.
- **Allocations** (§2.12a): the cap per source (the budget prorated by the
  allocations' validity, the room MIN(left, the licence limit of the day's
  months and rates), shared by every draw on the source; a day with none of
  the source's allocations in force uncapped, its room blank and its use not
  counted, engine ≥ 1.70.0, probes `cap-before-licence` and
  `cap-licence-from-september`), a demand-sized off-take into a
  capped unit sized to MIN(demand, its surface room) (§2.6a, engine ≥
  1.70.0, probe `offtake-into-capped-unit`), the `allocation_*`
  columns, and the summary's `capReached` and `limitBound` rows (with the
  day's kind); full-allocation runs (k per unit and water year over both
  sources, 1 in a year with none in force, probe `full-allocation-gap-year`,
  with a forecast tail, the floor held, the summary's `scaled` rows; k
  fitted on the demand before the demand factors, which then apply after
  it, engine ≥ 1.70.0); compare-only runs. The take at the river intake of a
  dam beside the river and the water such a dam gives other units (§2.12,
  engine ≥ 1.82.0: `intake_take`, `received_at_intake`, River to dam and the
  top-up off-take less the same day's spill at most that diversion, the river
  water used directly, dam rules and remote shares split by which side of
  the rule is measured at the intake).
- **Demand factors** (§2.3 item 4a) from `demandFactorFrom`.
- **Demand objects** (§2.7f): monthly and per-unit sizing (losses, monthly
  factors), schedules (always, yearly, a date range, Easter-relative, by
  weekday; the last window wins), the priority classes around the crop and
the ranks within one (engine ≥ 1.64.0),
  returns and external destinations, and the basic-needs floor under a
  demand factor.
- **River off-takes** (§2.6a): network order with off-takes, demand and
  capacity sizing (shares of the destination's need, the dam top-up), rates
  by month, daily caps, priorities, hands-off flows (and the EWR), canal
  losses and their return to a chosen unit, off-take water used first at the
  destination, and the attribution's seepage legs.
- **Other water users** (§2.7c): priority and non-priority, returns, the priority users’
  requirement passed by the farms upstream, boreholes on users.
- **Supply rules** (§2.7e): river first, the trigger with its stop level,
  run of river, pump capacities, what the pump must leave in the river.
- **Dam curves and releases** (§2.7a): survey curves (sorted, rejected when
  unusable) with the evaporation limiter on a segment's slope, pass-inflow
  and fixed releases with the outlet capacity, and the fixed release's room
  for transfers.
- **Hands-off flows** (§2.7h): a flow by month and/or the EWR at the farm,
  on farms with and without a dam; River to dam by month.
- **River abstractions** (§2.7j, engine ≥ 1.65.0): the crops or a demand
  object on a river pump of their own beside the dam, the dam side serving
  the rest, the takes by supply level from the flow passing the dam above
  what must pass, pools drawn after the flow, refilled last; storage only from engine 1.86.0 (no evaporation).
  Not the pump-limited measure of engine 1.66.0 (`river_pump_limited@`): the
  model doesn't write it, so the comparison notes it as engine-only; the
  engine's own self-checks (`checkWorkings`, `checkReportTotals`) bound it.
  Nor the unmet demand of engine 1.111.0 (`river_short@`), engine-only too:
  `checkWorkings` holds take + short = the demand after the restriction.
- **The crop supply table** (§2.7k, engine ≥ 1.73.0): the crops' demand
  in shares of the unit's dam side, the crops' river abstraction and another
  unit's dam; the remote share settled in the supplying unit's step before
  its spill, pro rata between receivers, through a pipe; the receiving unit
  after its source in the network order, and a remote share the unit drains
  into skipped; the remote share counted as a transfer in the EWR
  attribution (`remote_dam_in`, `remote_dam_out`).
- **Bed losses** (§2.6b, engine ≥ 1.75.0): MIN(cap, f × outflow) lost in
  the reach below any node but the outlet, the node below receiving the
  rest; a priority user's claim grossed up through every reach on the way, and
  the requirement crossing each less what the claims were grossed up by for
  it (`reach_loss`, `senior_reach_loss`). By month (engine 1.116.0): each
  day takes its calendar month's share and cap, in the loss and the
  gross-up alike; a third of the losing nodes in the random networks draw a
  share row, a cap row or both, some months 0.
- **A unit's base-flow loss and gain** (§2.6b, engine 1.86.0): MIN(loss, I)
  taken off the unit's runoff and the gain added before the dam/river split,
  the priority pass and the hands-off flow, the runoff column staying I; the
  EWR attribution's net impact reading the runoff after them
  (`baseflow_loss`, `baseflow_gain`; probe `baseflow-loss-and-gain`, and a
  quarter of the random networks). By month (engine 1.116.0): each day takes
  its calendar month's loss and gain; a third of those units draw monthly
  rows, some months 0. The natural flow routed net of the losses (a Reserve
  rule table's site, the WR2012 check) is not modelled here; the engine's
  `run.reachLossNatural.test.ts` covers it, by month too.

Every daily series these produce is compared (the per-rule transfer and
per-object columns included), and `RunSummary.allocations`' run-dependent
rows (`capReached`, `limitBound`, `scaled`) within the same tolerance.

## What per-unit rain covers

Added on engine 1.78.0 (issue #482 part E), written from docs/model.md
§2.4h, in about a third of the random networks and most dense ones
(`generate.py` `add_unit_rain`, its own random stream, so the rest of a
network is unchanged):

- **The rule** each land unit (a farm with an area above 0) gets, from the
  records the input holds (any reading at all, a negative one on a unit's
  record being a no-data code): its own gauge; the catchment gauge × clamp(unit
  MAP ÷ gauge MAP); its own CHIRPS; the catchment forcing. A record of
  nothing but blanks and no-data codes is no record.
- **Each rule's chain**, day by day: the gauge rain G (the prepared catchment
  rain on its recorded days, before the CHIRPS infill; a negative reading is
  a reading and runs as 0), the unit's own gauge after the catchment's
  checks (below), the unit's CHIRPS levelled by clamp(unit MAP ÷ its
  mean annual rain) over the complete calendar years in the MAP period (every
  complete year of the record when fewer than 10 are there; with none, the
  catchment's §2.4b monthly factors, else raw; complete years averaging 0 mm
  make it unusable, below), then the catchment's rain × the MAP ratio (else
  × 1), and 0 mm with no value.
- **Forecast days** through the catchment's rain (× the MAP ratio on a unit
  where rule 2's conditions hold, or levelled like the unit's CHIRPS for a
  CHIRPS-GEFS forecast, below), the warm-up cycling each unit's historical
  days only.
- **Runoff**: GR4J per land unit with the one parameter set, the catchment
  PE and its own area; its runoff as the unit's local inflow in place of
  natural × share; natural flow the units' sum; the catchment area the units'
  areas summed (`catchmentAreaKm2` ignored); the catchment's GR4J series as
  the units' area-weighted means; no land unit at all runs the catchment
  rain, as without the setting.
- **Off**: a network with unit records and MAPs but `mode: 'catchment'`
  (15 % of those networks) runs as without them.
- **The reference gauge** (engine 1.80.0, issue #500, §2.4h *Reference
  gauge*), in half the per-unit networks (`add_unit_rain_reference`, drawn
  last from the same stream): the catchment gauge or a farm's own as the
  reference gauge, a reference farm (now and then one without area, so not
  a land unit), and its cell series (the gauge × a bias per calendar month,
  some past the clamp, with gaps and a no-data code, or none). Python fits
  the 12 factors from the text (90 shared days and 50 mm, else 1; the
  clamp) and levels every unit's CHIRPS by factor × k_unit (below; until
  issue #500's decisions, × clamp(unit MAP ÷ the reference unit's MAP)). The
  ensemble's engine-only `pinnedFactors` is outside it.
- **Issue #500's decisions** (operator, 2026-10-09; `model.py` written from
  the issue's decision table, ahead of the docs; `generate.py`
  `add_unit_rain_decisions`, its own random stream):
  - *1a, k_unit*: with a reference, a unit's CHIRPS reading v is
    v × f[month] × k_unit, k_unit = clamp(unit MAP ÷ the unit's mean annual
    (CHIRPS × f)) over its complete calendar years in the MAP period (every
    complete year with fewer than 10 there); without a MAP, or with no
    complete year yet, k = 1 (the factors alone). The reference unit is
    levelled the same way.
  - *1c*: the reference fit reads the checked gauge rain: the catchment
    gauge as rule 2 reads it (after §2.4c and §2.4d, before the CHIRPS
    infill), a unit's own gauge after item 6's checks, and leaves the
    accumulation windows (and readings set aside after an outage) out, as
    §2.4b does.
  - *4*: `UNIT_MAP_MIN_YEARS` = 10, for the MAP factor and k_unit alike.
  - *5*: with `forecastRainSource` 'chirps_gefs', a unit whose chain falls
    to the catchment's rain on a forecast day (the catchment's rain from
    `rain_forecast_mm`) and has usable CHIRPS of its own takes the forecast
    levelled like that CHIRPS: a level that reaches the unit's MAP (f ×
    k_unit, rule 3's MAP factor) alone; one that only shapes it (§2.4b
    factors, f without k_unit) × the MAP ratio too; raw CHIRPS, and
    otherwise, and for 'other' or absent, × the MAP ratio as before.
  - *6*: a unit's own gauge (negative values blanked as no-data codes) goes
    through `prepare_rain`, the catchment's §2.4c zero runs and §2.4d
    accumulations, with the catchment's modes, fill threshold and
    data-quality limits but none of its dated lists, against the unit's own
    CHIRPS, else the catchment's; a day the checks remove falls to the next
    link of rule 1 (own CHIRPS, levelled).
  - *7a*: a unit's CHIRPS whose complete years average 0 mm (with a MAP or
    without one) is unusable: every link reading it is skipped, with or
    without a reference.

Compared: each land unit's `rain_unit` and `runoff_natural`, and every
series downstream of them.

Points of issue #500 the decisions left open, each now pinned by a probe
and settled by engine 1.85.0 (§2.4h):

- **A unit gauge's checks and the catchment's dated lists.** The listed
  missing periods, keep-dry periods, kept readings and listed accumulations
  name days of the catchment gauge's record, so they don't apply to a unit's
  gauge; the modes, the fill threshold and the data-quality limits do
  (probe `unit-rain-gauge-catchment-settings`, unit u1). This harness first
  applied the missing periods too.
- **Which CHIRPS those checks read.** The unit's own, else the catchment's
  `rain_chirps_mm` (the same probe, unit u2). This harness first gave a
  unit without CHIRPS of its own none, so no fill threshold and no
  accumulation test.
- **Accumulation windows in the reference fit.** Left out, as §2.4b leaves
  them out, for the catchment gauge and a unit gauge alike (probes
  `unit-rain-reference-checked` and `unit-rain-reference-unit-gauge-checked`,
  June 2018). This harness first fitted on the spread rain.
- **Unusable CHIRPS without a MAP**: yes (probe `unit-rain-unusable-chirps`,
  unit c0), and **a CHIRPS-GEFS forecast on a unit without a reference**:
  rule 3's levelling (probe `unit-rain-forecast-gefs-noref`). The engine
  agreed with this harness's reading on both. The run summary's `unitRain` block (rules,
factors, day counts, per-unit balances) is a reduction of these and not
compared; the engine's `checkRunoffBalance` closes it. The areal correction
(§2.4g) stays unsupported, so a rule-4 unit runs on the catchment rain × 1.

## What rainfall stations cover

Added on engine 1.91.0 (issue #553), written from docs/model.md §2.4i, in
about 30 % of the random networks and 65 % of the dense ones (`generate.py`
`add_rain_stations`, its own random stream, drawn last, so the rest of a
network is unchanged; station records reach up to six years before the
network so some pairings have their five years):

- **The rule** for the catchment (`settings.rainStations.catchment`) and
  for each land unit (`units`): the station's checked reading × r, r =
  clamp(area MAP ÷ station MAP, 0.25–4), × 1 with `scaleToMap` false or
  either MAP missing; on its gaps the patching priority (`patch`, engine
  1.105.0, issue #612; default [CHIRPS]), the first source with a value: a
  patch station's checked reading × its own r (skipped with no record, or
  with no MAP under scaling), or the area's CHIRPS (`rain_chirps_mm`, a
  unit's `rain_chirps_mm@<unit>`) × the area's pairing factor against
  `correctAgainst` (default its own station), as is; then the catchment:
  the forecast, a unit: the catchment forcing × 1; else 0 mm. A patch day
  is catchment rain like a station day. The generator gives 40 % of the
  assignments a random patching priority (other stations shuffled, CHIRPS
  anywhere or absent, now and then the main station, a repeat, a station
  with no record or an empty list), drawn last.
- **The checked record**: negative values blanked; §2.4c and §2.4d with the
  catchment's modes, threshold and limits but none of its dated lists,
  against the CHIRPS at the station (its cell, else its site unit's CHIRPS,
  else the catchment's); the station that is the catchment gauge
  (`isCatchmentGauge`) with the dated lists too, against the catchment's
  CHIRPS (below); then the unreliable periods blanked.
- **The pairing** (per area since engine 1.105.0, issue #612): per calendar
  month Σ (station × r) ÷ Σ CHIRPS of the area (a unit's own, the
  catchment's), r the area's ratio to the correcting station, on the days
  both have a reading (accumulation windows out), whole records, 90 days and
  50 mm else 1, clamped; one per (station, area); refused with no record, no
  CHIRPS for the area, or fewer than 5 complete calendar years in
  common, counted on the record as the forcing reads it (engine 1.96.0,
  engine-audit.md RS6): a spread accumulation's days count as read, while
  an unreliable day, a blank outage and the reading set aside after it, or
  a window's blank days run as recorded make the year incomplete. A pairing
  with too few complete years, or a correcting station with no record, is
  **levelled** instead (engine 1.124.0, engine-audit.md RS8): the area's
  CHIRPS × one factor in every month, clamp(the station's MAP × r ÷ the
  CHIRPS mean annual rain over the MAP period's complete years, else every
  complete year); still refused with no CHIRPS for the area, no station MAP,
  no complete CHIRPS year or a 0 mm mean.
- **The catchment under its station**: the stored gauge unread, no §2.4b
  factors, the catchment MAP `catchmentMapMm` (when in 1–12 000 mm) else the
  land units' area-weighted mean (none, so r = 1, when a land unit has no
  MAP), the run window from the first to the last day the catchment rain has
  a value (a checked station day, a patch day, a corrected CHIRPS day, a
  forecast day) inside the spans of the station's stored record, the CHIRPS
  and the forecast.
- **Units without a station** keep §2.4h's chain on the catchment's rain,
  the station's when the catchment has one: rule 2's gauge rain is station ×
  r and its MAP ratio divides by the level that rain is at, station MAP × r
  (`gaugeMapMm` only switches rule 2 on; without the station's MAP rule 2
  doesn't apply), the same ratio on the unit's gaps and forecast days; a
  `rain_catchment_mm` reference gauge is fitted on station × r with the
  station's accumulation windows left out. An assignment without a station
  id, or naming a station without a record, runs as without it.

Compared: `rain_final`, `rain_used`, each land unit's `rain_unit` and
`runoff_natural` and everything downstream. `summary.stations` is a
reduction of these and isn't compared. The engine-only pinned pairing
factors (`rainStations.pinnedFactors`) and a unit's own forecast
(`rain_forecast_mm@<unit>`, outlook members) stay out (§ Phase 2b).

Probes: `station-units` (two units sharing a station at ratios 1.2 and 0.7,
ratios clamped up and down, `scaleToMap` false, `correctAgainst`, a unit
without CHIRPS, a unit without a MAP, a unit without a station; gap,
no-data, zero-run and unreliable days on the corrected CHIRPS; a pairing on
a site unit's CHIRPS with a month under 50 mm, one on a cell with a clamped
month; the catchment's missing list not applied), `station-pairing-refused`
(five complete years fitted, four levelled to the MAP (engine 1.124.0), a
unit without CHIRPS on the four-year station refused, a spread accumulation
window counted as read so its year is complete, a station with no CHIRPS at
it, `correctAgainst` a levelled pairing), `station-patch` (issue #612, on
station-units' network: a unit patched from another station at that
station's own ratio then CHIRPS, one with CHIRPS first, a station without a
MAP skipped under scaling and read × 1 without it, an empty priority),
`station-pairing-as-recorded` (the same
with accumulations run as recorded: the window's blank days make its year
incomplete, so that pairing is refused), `station-catchment` (no `unitRain` set, so Per unit from 1.109.0, on a station that is
the catchment gauge: the units' mean MAP, its missing list, its zero run
checked against the catchment's CHIRPS, a refused pairing falling to the
forecast), `station-catchment-map` (an entered catchment MAP, clamped; the
catchment's CHIRPS × a site unit's pairing; a unit on a refused pairing
falling to the station-forced catchment rain), `station-catchment-window`
(the run window from the checked station days),
`station-catchment-reference` (the reference fit on station × r, its
window left out) and `station-catchment-rule2` / `-no-map` (rule 2 at the
station rain's level, 900 mm not `gaugeMapMm`'s 450, on station days, gaps
and the forecast; no rule 2 without the station's MAP).

## What the EWR split covers

The unit shares (model.md §2.5, §2.5b; one way only from engine 1.105.0,
issues #615 and #616): each unit's one share, which splits the EWR, the
senior users' claims (§2.7c) (and, under Fragmentation until 1.109.0, the flow), is its own
natural runoff (days above 0) summed over the complete water years of the historical days, else every historical day,
÷ the units' total in node-id order, every farm without runoff at 0; with no
runoff over the period, each land unit's area ÷ the land units' total; with
no land unit, every share 0. The runoff is the units' `runoff_natural`
(Fragmentation's share runs, 1.105.0 – 1.108.x, are gone with it). The retired
`settings.ewrSplit` (1.94.0 – 1.104.x), `settings.flowShareMethod` and
`settings.hiLoSplit` are ignored, and the generator no longer sets them. Compared: every unit's `ewr` and everything downstream
(`ewr_cumulative`, `ewr_shortfall`), on every network. Probes:
`ewr-split-station-units` (station-units' network: two units on one station,
one draining into the other, twelve calendar years whose complete water years
leave out the first nine months), `ewr-split-short-run` (eight months, no
complete water year: the whole run), `ewr-split-fragmentation` (the first on
the retired `catchment` setting, which runs Per unit from 1.109.0),
`fragmentation-retired-unset` (unit-rain-rules' network with no `unitRain`
at all: Per unit's defaults, issue #658) and
`unit-shares-senior-user` (that network with a senior user below u1 and u2,
whose claims the shares split, §2.7c). Mutants: the shares ignored, the retired Fragmentation still running when `unitRain` is absent, null or `catchment` (replacing 1.105.0's two share-run mutants), the MAR
taken over every day instead of the complete water years, and the flow, the
EWR or the senior claims split by area instead of the shares.

## What phase 2b covers so far

Phase 2b (tracking item: docs/followups.md § Verification) adds the rest of
the model one feature at a time, each written from its docs/model.md
section, from its own random stream in the generator (so every other draw
of a seed is unchanged), with probes and mutants:

- **Each unit's own A-pan** (§2.3b, engine ≥ 1.117.0; `generate.py`
  `add_apan_units`, a quarter of the random networks and half the dense
  ones; `model.py` `apan_units_of`): under `apanBasis` `"units"` a land
  unit with a row in `apanUnits` reads it for its crops' gross demand and
  irrigation-system weighting, its dam's evaporation and its GR4J PE (pan
  coefficient × its month ÷ the month's days, not under a monthly PE row);
  everything else, a land unit without a row and a dam on a farm with no
  land among them, reads the covered units' rows area-weighted in node-id
  order, and the catchment's `pet` column is the units' PE area-weighted.
  The daily A-pan record isn't read. Rows for nodes that aren't land units
  are ignored, and the catchment basis with rows stored changes nothing.
- **The daily A-pan record** (§2.3a, engine ≥ 0.38.0; `generate.py`
  `add_apan_daily`, a quarter of the random networks and most dense ones):
  on a day `evap_apan_mm` has a value ≥ 0 the crops' gross demand is
  Σ area × crop factor × that value ÷ 1000, the dam's evaporation depth the
  lake factor × it and, under pan coefficient × A-pan, GR4J's PE the pan
  coefficient × it; a blank or negative day and the days outside the record
  read the month's mean spread over the month; a monthly PE row never reads
  it; the planting efficiencies' weights stay on the monthly means; and the
  record counts as evaporation for `GR4J_NO_PET` (§ Findings). Probes
  `apan-daily`, `apan-daily-monthly-pe`, `apan-daily-only` (monthly means
  all 0), `apan-daily-no-pet` and `apan-daily-outside-run`.
- **Demand factors by part and dated demand factors** (§2.3 item 4a,
  §2.7f, scenarios.md § Demand scaling; engine ≥ 1.45.0 and ≥ 1.82.0;
  `add_demand_parts`, a quarter of the random networks and most dense
  ones): a farm's `partDemandFactor` on its crops (F) or on its demand
  objects of one category, multiplying the unit's `demandFactor`; each
  `demandFactorWindows` window's 12 multipliers on its days from–to
  (inclusive, either end open), the whole demand's on every part and a
  part's on that part only, users' too; all of them 1 before
  `settings.demandFactorFrom`; an object's combined factor through the
  basic-needs floor; after a full allocation's k. Probes
  `demand-parts-windows` and `demand-parts-windows-from`.
- **Land cover** (§2.5a, engine ≥ 0.24.0; `add_land_cover`, a quarter
  of the random networks and most dense ones): each farm's patches in id
  order, f = area × cover ÷ the unit's area (scaled together to 1 when the
  condensed areas exceed the unit), MAR_u and LOW_u from the class's or the
  patch's own reductions, the threshold q = the unit's natural MAR share ×
  the historical natural flow's Q75, the reduction LOW_u × MIN(I0, q) +
  MAR_u × MAX(I0 − q, 0) taken off the unit's runoff before the base-flow
  loss, the dam split and the EWR attribution, `landcover_reduction` on the
  unit and for the catchment; patches on a gauge, a user or a farm without
  area skipped. Probes `land-cover-q75`, `land-cover-odd-days`,
  `land-cover-baseflow`, `land-cover-ewr`, `land-cover-forecast-tail`.
- **Development that changes during a run** (§2.7g, engine ≥ 1.30.0;
  `add_development`, a quarter of the random networks and most dense ones):
  each day's dam capacity, the entered one × k(t) = MAX(0, 1 − rate ×
  (t − survey) ÷ 365.25) × [t ≥ in service], run back before the survey
  too; the starting storage at the first day's capacity; dead storage, the
  trigger and stop levels, the emergency and drought borehole levels, a dam
  rule's reserve and the survey curve's volumes scaling with it (the
  full-supply area not); storage above the day's capacity spilled; a day
  with no capacity running as a unit without a dam (what is routed to it
  spills, no release or pass-inflow target, dam-target boreholes direct,
  emergency ones after the supplemental ones while the empty dam is below
  their level, a trigger rule reading the empty dam's level); the
  `dam_capacity` column; and `abstractionFrom` on farms and users (no
  crop, object or user demand before it, the soil-water store running on,
  a full allocation fitted on the days from then). Probes
  `development-sediment`, `-curve-none`, `-in-service`, `-in-service-emergency`, `-in-service-trigger`, `-in-service-trigger-zero`,
  `-filled-run-of-river`, `-abstraction`, `-abstraction-gap-year`, `-rate-no-survey`.
- **River off-takes sized by a diversion curve** (§2.6a, engine ≥ 1.113.0;
  `add_diversion_curves`, a third of the random networks' off-takes and two
  thirds of the dense ones'): the share MIN(m, a · x^b ÷ 100) of the river
  leaving the source, x that flow (or the natural flow there: the runoff of
  the source and every node above it, before land cover and any use) in the
  curve's unit (L/s, m³/s, m³/day, Ml/day), asked up to the rule's capacity
  and shared in bands at the keeps like any off-take; an incomplete curve
  takes nothing; a curve rule takes no share of its destination's need.
  Probe `diversion-curve-canal` (a canal of the client's shape, invented numbers, in L/s and in
  m³/s, and reading the natural flow below an irrigating farm, beside a
  demand-sized off-take into the same canal head).
- **A transfer split between destinations** (§2.6, engine ≥ 1.114.0;
  `generate.py` `add_transfer_splits`, a third of the random networks'
  rules and two thirds of the dense ones'): `model.py` `split_transfers`
  runs a rule with two to five valid destinations as one rule per
  destination, `<id>#<k>` (its own `transfer_rule@<id>#<k>` series), with
  that share of the rule's rates and daily cap and, for a curve, of a and the
  largest share; a demand-sized split's pieces each ask their share of the
  sum of their destinations' needs. A list the run can't use (shares off
  100 %, one twice, the source, more than five, a first that isn't
  toNodeId) runs as all of it to toNodeId; one destination is the rule
  itself. Probes `split-40-60-canal` (a capacity canal 40/60 after 15 %
  losses and a hands-off flow; a dam rule 30/70 whose first receiver is
  nearly full; a one-curve rule 25/75 whose largest share binds) and
  `split-demand` (50/50 sized to the need, one destination needing nothing,
  beside an unsplit off-take into the same unit).
- **A maximum or a formula by month** (§2.6a, engine ≥ 1.114.0;
  `add_monthly_diversions`, half the curve rules, two thirds dense):
  `model.py` `diversion_curves` reads `monthlyDiversion`, twelve entries
  Oct–Sep, each a curve (with the rule's unit and basis) or none (a month up
  to its rate, as a capacity-sized rule); without the list, the one curve in
  every month; any incomplete month, no curve at all, or the one-curve fields
  set beside the list, and the rule takes nothing. Probe
  `monthly-formula-mix` (January and March formulas around a February
  maximum, split 20/30/50, beside a one-curve rule and one with an
  incomplete month).

- **Drought restrictions** (§2.7i, engine ≥ 1.54.0; a Priority user's
  fixed restriction %, 1.86.0; a new dam's first filling, 1.70.0;
  `generate.py` `add_drought_restriction`, 30 % of the random networks and
  70 % of the dense ones; `model.py` `drought_rule`, `drought_day_kind`,
  `drought_share_level` and the start of each day): the level decided on
  review dates from the storage the day starts with (Σ storage ÷ Σ the day's
  capacity over every farm dam, the listed ones or the unit's own, dams with
  no capacity today left out), the deepest level whose `belowPct` the share
  is below, held until the next review or lift; a fresh run's first day
  reviewing when the latest date before it is a review; a dam in service
  after the first day filling until it starts a day at θ, each review read
  with every filling dam out and in and the milder applied; per cut unit
  F′ = F(1 − c_crops), each object d(1 − c_cat) floored at MIN(B, d), the
  sources, the dam side, transfers' room and demand-sized off-takes on
  D′; a Priority user's demand × (1 − its %) on days its shared level cuts
  some part, its claims upstream following; `demand`, `deficit`,
  `crop_requirement` and `object_demand@` unrestricted; the columns
  `restriction_level`, `restriction_cut@<part>` and `restricted_demand`.
  The EWR trigger runs only in a scenario (§2.9g), so a project rule's
  `ewrTrigger` is ignored, and snapshot resumes stay out (verify/ runs fresh
  runs only). Probes `drought-first-review`, `-first-lift`, `-filling`,
  `-own` (a share exactly at `belowPct`), `-dams`, `-rule-dams-empty`,
  `-rule-dams-twice`, `-rule-nodes-twice`; 27 mutants. What the docs left
  open (the output columns that stay unrestricted, `limitBound` on the
  unrestricted shortfall, a junior user's % and a project rule's trigger
  ignored, and that a rule breaking its field table isn't applied at all
  while an id that doesn't fit is left out) was settled from `runModel` and
  written into §2.7i. CI's 200 + 200 networks found the last one: `model.py`
  had run a `dams` rule with an empty or repeated `damNodeIds` (the
  generator draws both) where the engine applies no rule; no engine change.

- **CHIRPS fit ranges** (§2.4b *Fit period and per-range factors*, engine ≥
  0.29.0; `generate.py` `add_chirps_fit_ranges`, 30 % of the random networks
  with CHIRPS and 70 % of the dense ones: 43 and 105 of seeds 1–200; `model.py` `fit_ranges`, `fit_range_of_year`, `fit_chirps_factors`
  and `ChirpsFactors`): with `settings.chirpsFitPeriod` a list, one set of
  factors per range, fitted only on its water years, with the same days and
  years left out, minimum sample and clamp as the whole-record fit; a month
  short in its range takes the range's pooled factor, and a range too short
  for that the month's factor over all the listed ranges together; a year
  no range holds is in no fit, and its gaps take the nearer range's factors
  (the later on a tie, the first or last outside them); the accumulation
  check, a unit's CHIRPS without a MAP (§2.4h) and the `chirps_factor` and
  `rain_chirps_corrected` columns read the day's own range; a range that
  breaks the rules (anything the API refuses: backwards or fractional
  years, years outside 1800–2200, no reason or one over 500 characters or
  not text, an extra field, an entry past the first 100; and a year shared
  with a usable range listed before it) ignored on its own, and a list with
  none left fitted over the whole record. Probes `chirps-fit-ranges-nearest`,
  `-record`, `-record-pooled`, `-short`, `-off-record`, `-accumulation`,
  `-reason-500` and sixteen `-invalid-*`; 21 mutants. What §2.4b left
  open (how near a range is, what
  "the factor over all the listed ranges" is when that fit is short too,
  which factors the accumulation check reads, and what a run does with a
  list the API would refuse) was settled from `runModel` and written into
  §2.4b; no engine change. Coverage counts
  `chirps_fit_ranges`, `chirps_fit_range_pooled_months`,
  `chirps_fit_range_record_months` and `chirps_fit_outside_range_days`.

- **Rain-source periods with fixed factors** (§2.4e, engine ≥ 0.30.0;
  `generate.py` `add_rain_source_periods`, a quarter of the random networks
  with a catchment gauge and 60 % of the dense ones, less those with the
  catchment's station or a station that is the catchment gauge: 26 and 44
  of seeds 1–100, some of their periods fitted and some beside a gauge MAP
  or a reference gauge, as the two entries below say; `model.py`
  `rain_source_periods`, `rain_source_unsupported` and `prepare_rain`):
  over each period (inclusive) a day's catchment rain is
  `rain_catchment_alt_mm` × the period's factor for the day's calendar
  month (the 12 listed Oct … Sep), the gauge's own reading never used; a
  day the alternative series lacks takes CHIRPS × the §2.4b factors, then
  the forecast, then nothing; the replaced days are in no §2.4b fit
  (per-range fits too) and the low-vs-CHIRPS years are judged without
  them; a flagged zero run claims no day inside a period, and an
  accumulation window overlapping one is dropped; the run window extends
  to the alternative series' first and last day inside a period; a unit's
  own gauge and a rainfall station are checked without the periods. Probes `rain-source-periods` and
  `rain-source-periods-ends-before`; 15 mutants; coverage counts
  `rain_source_periods`, `rain_source_series_days` and
  `rain_source_gap_days`. The run window
  under a period has probes of its own, `rain-source-window-alt-past-period`
  and `rain-source-window-gauge-past-alt`, and three of those mutants (§
  Findings).

- **Rain-source periods beside a gauge MAP or a reference gauge** (§2.4e
  with §2.4h; 2026-12-26; `model.py` `unit_rain_forcing` and
  `reference_factors`): rule 2's gauge rain, and the checked catchment
  rain the reference fit reads, are the prepared catchment rain on the
  days it has a value, after the periods and before the CHIRPS infill. So
  a period day its series reads is gauge rain (the series × the period's
  factor, then × the unit's MAP ratio, or summed against the cell), and a
  period day the series lacks, which only the CHIRPS fallback fills, is
  not: a rule 2 unit goes on to its own CHIRPS there, and the reference
  fit leaves the day out. Probes `rain-source-gauge-map` (a unit with its
  own CHIRPS, at a level the catchment's never is, which is what tells the
  series from the fallback; a rule 1 unit whose third link reads the
  period's series) and `rain-source-reference` (the bias correction off,
  so the fallback is at no gauge's level); 6 mutants. The random networks
  draw periods beside both since 2026-12-26 (`add_rain_source_periods` no
  longer leaves out a network with a gauge MAP or a reference gauge):
  beside a gauge MAP in 2 random and 12 dense networks of seeds 1–100,
  beside a reference gauge in 4 and 8.

- **Rain-source periods with fitted factors** (§2.4e `'fit'`; 2026-12-26;
  `model.py` `fit_rain_source_factors`, `rain_source_fit_reference_ok`):
  factor(m) = (Σ catchment ÷ Σ reference over month m of the reference
  era's water years) ÷ (Σ alternative ÷ Σ reference over month m of the
  period), each ratio a month's own with 90 shared days and 50 mm of
  reference rain, else the pooled ratio over all months with the same
  minimums, else none; the result clamped to 0.25–4; the catchment side
  on the days the §2.4b fit trusts (outside every period, off the listed
  missing days, the flagged zero runs not kept dry and the accumulation
  windows, outside the low-vs-CHIRPS years); the reference
  `rain_chirps_mm` or `rain_reanalysis_mm`; a month without a factor
  falls through to the CHIRPS fallback. Probes `rain-source-fit`,
  `rain-source-fit-reanalysis` and `rain-source-fit-thin`; 11 mutants;
  coverage counts `rain_source_fitted_months` and
  `rain_source_unfitted_months`. The random networks draw fitted periods
  since 2026-12-26 (`generate.py` `fit_period`, from a stream of its own:
  30 % of the periods, 45 % in the dense networks; 16 of 39 periods in the
  random seeds 1–100 and 29 of 63 in the dense): `'fit'` with a
  `fitReference` and no provenance, the reference the catchment's CHIRPS
  or a `rain_reanalysis_mm` drawn for it (in 8 and 13 networks), its era
  one to four water years on the record or, now and then, off it (no
  factor in any month), and half of them stretched to 2–4 years so a
  month's own ratio can reach its 90 shared days. The generator draws
  nothing of the list below (`test_rain_source_cases_drawn`).

  **This moved some seeds' networks** (2026-12-26): a network that gained
  a period beside a gauge MAP or a reference gauge, or whose period became
  a fitted one, is a different input from the one its seed made before:
  28 of the random seeds 1–200 (22, 36, 38, 39, 44, 46, 62, 67, 71, 72,
  76, 84, 86, 90, 92, 95, 97 and eleven past 100) and 65 of the dense
  (2, 7, 8, 9 among the mutants' first twelve; none of the random first
  twelve). Every other seed's network is byte for byte the one it was:
  the fitted periods draw from their own stream, so the first stream's
  draws don't move.
  Both named regression seeds moved (dense 3021 gained a fitted period
  over its whole record, and its farm's 179 volume days became 171; dense
  144's second period became a fitted one), so the named regressions now
  run kept inputs (§ Running it), the networks as they were found.
  The fitted periods also reach the window rule outside its probe: on
  random seeds 95 and 196 and dense seeds 9, 78, 95 and 196 the run's
  window turns on whether the alternative series' days in a month without
  a factor hold it. The engine agrees with `model.py` on all six (they
  don't: dense 9 is refused by both for want of evaporation inside the
  window, the others end 12 to 42 days earlier or start 17 days later
  than they would). No generated network reaches the ratio of 0; its
  probe does.

  The five points §2.4e had left open, written into it the same
  day and each with its probe (`rain_source_fit_gaps`) and 7 more mutants:
  a pooled sample of exactly 90 shared days is fitted
  (`rain-source-fit-pool-90`); a period ratio of 0 gives the month no
  factor and a reference-era ratio of 0 the clamp's 0.25, neither taking
  the pooled ratio (`rain-source-fit-zero-ratio`); with accumulations as
  recorded a window's days still stay out of the catchment side
  (`rain-source-fit-as-recorded`); a fitted period with a `provenance` is
  dropped and its days run as unlisted (`rain-source-fit-provenance`,
  `model.py` `rain_source_kept`); and the run window doesn't follow the
  alternative series' days in a month without a factor
  (`rain-source-fit-window-no-factor`).

  Three corrections from the engine review of those five (same day). The
  reference-era ratio of 0 is pinned **as the engine does today and is
  provisional**: nobody has given a hydrological reason why 0 mm on the
  primary gauge over a wet reference is a ratio (0.25 after the clamp)
  while the same reading on the alternative gauge is "not reading" (no
  factor), so §2.4e marks it for the client's hydrologist and
  `rain-source-fit-zero-ratio` only says what the engine does. The pooled
  ratio's 50 mm is now pinned apart from its 90 days: at 101 shared days
  the reference totals 49.49 mm (`rain-source-fit-pool-mm-under`: no
  factor) or 50.5 mm (`rain-source-fit-pool-mm-over`: fitted), with one
  more mutant that drops the millimetres alone, which the first of the two
  catches and no other case does (it was missed by the examples, every
  other probe and 12 + 12 networks, 173 cases; the older "no minimum
  sample" mutant drops both limits at once). And the windows that stay out
  of the catchment side are every window but a reading confirmed under
  `keepReadings`, which enters the fit as one day's rain; §2.4e said "in
  either mode" without the exception. `model.py` refused `keepReadings`
  by name then, so that case had an engine test
  (`rainSourcePeriods.fitGaps.test.ts`) and no probe; it has both now
  (*Kept readings* below).

  **A period listed over a dropped one** (2026-12-26). A fitted period
  with a `provenance` is dropped and its days run as if it weren't
  listed, so its span is no period's. `rain_source_unsupported` still
  counted it, and refused a later period lying over it as an overlap
  rather than comparing it. It now counts the kept periods' spans only (a
  dropped period is still read for its shape, and two kept periods still
  may not overlap). Probe `rain-source-over-dropped`
  (`rain-source-fit-provenance` with a third period, on fixed factors,
  inside the dropped one's span): the engine keeps the third period, as
  `model.py` does, and every column agrees. One more mutant drops the
  third period with the one it lies over; that probe alone catches it.

- **Kept readings** (§2.4d `keepReadings`, 2026-12-26; `model.py`
  `prepare_rain`, `dated_periods_ok`): a detection whose reading day is
  inside a kept period, a window's reading or a reading set aside after
  an outage, is one day's rain. In either accumulation mode it stays on
  its day, no window is spread for it and no day set aside; it counts in
  the §2.4b fit and in a §2.4e fitted period's catchment side; and the
  blank days before it are filled as any blank day is (CHIRPS × the
  factor, then the forecast). Written from §2.4d's *Interplay* and its
  settings table and §2.4e's *Accumulations run as recorded*. §2.4d
  doesn't say in so many words what the blank days before a kept
  window's reading run as; "stays as recorded" was read as "the
  detection is gone", and the engine agrees on every probe. Probes
  (`keep_readings`), each with a second detection that isn't confirmed
  as its control, the kept period the reading day alone:
  `keep-readings-chirps-fit` (the kept 70 mm enters October's §2.4b
  factor, 1.686 against 1.5 without it), `keep-readings-outage` (a
  reading after a 150-day outage runs as recorded, the one after a
  160-day outage is set aside), and `keep-readings-fit` and
  `keep-readings-fit-as-recorded` (the kept reading enters the catchment
  side of a fitted period's October ratio with accumulations spread and
  as recorded). The engine agrees on all four. 9 mutants: the kept
  periods ignored; a kept reading still left out of the §2.4b fit, or
  of the fitted period's catchment side; the kept periods ignored when
  accumulations run as recorded (only `keep-readings-fit-as-recorded`
  can catch it); a window's reading kept but not an outage's (only
  `keep-readings-outage`), and the reverse; a kept period that must hold
  the whole window; one kept reading keeping every detection; and the
  blank days before a kept reading run dry. None is caught by the
  accumulation, outage, rain-source, station-catchment and unit-gauge
  probes that were there before (30 probes and 6 + 6 networks drawn
  before the generator planted any, 42 cases: 0 of 9). Coverage count
  `accumulation_readings_kept`.

  The generator draws them too (`generate.py` `add_keep_readings`, its
  own stream, after every other): in 8 % of the networks with a
  catchment gauge and CHIRPS (20 % of the dense ones) it plants an
  accumulation the check can detect (3 to 7 blank days, then 25–90 mm,
  CHIRPS dry round the reading and wet before it) and keeps its reading
  in most of them. The first stream's accumulation writes zeros before
  its total, which since engine 1.84.0 make no run, so until now no
  generated network held a detected window on the catchment gauge: the
  probes alone reached §2.4d there. **This moves seeds**: 14 of the
  random seeds 1–200 (6, 7, 25, 43, 45, 50, 67, 71, 100, 102, 113, 135,
  189, 196) and 31 of the dense (5, 6, 7, 8 among the mutants' first
  twelve) have a different catchment gauge and CHIRPS round the planted
  days, and most of them a kept period; every other seed's network is
  byte for byte the one it was. A reading is kept, as one day's rain,
  on 9 of those random seeds and 18 of the dense (16 a window's, dense
  28 and 31 a reading after an outage), and a window is spread or run as
  recorded on random 43 and dense 8, 43, 101, 151 and 172. The named
  regressions run kept inputs (§ Running it), which this doesn't touch.

- **Keep-dry periods, the keep-dry guard and listed accumulations**
  (§2.4b *Keep-dry guard*, §2.4c `keepDry`, §2.4d *Precedence* and
  `addAccumulations`, 2026-12-26; `model.py` `prepare_rain`,
  `doubted_keep_dry_years`, `listed_accumulations`). A flagged zero run's
  days inside a keep-dry period stay 0 and count in the §2.4b fit (mode
  `'missing'` only); a period drops any detection it touches. The guard is
  more than a warning: a run whose kept days CHIRPS contradicts takes its
  water years out of the fit whole, which moves the factors. A listed
  window's total is every reading in it, spread over its days, and its days
  stay out of the fit. Between the lists: a missing day beats a keep-dry
  and skips a listed window, as a rain-source period does; a listed window
  beats a detection, a keep-dry and a kept reading (`keepReadings` names
  detections); an earlier listed window beats a later one, and a skipped
  window bars nothing. The probes are `dated_lists`' variants, named
  `dated-*` and each described in its docstring. 40 mutants (`keep-dry:`,
  `keep-dry guard:`, `listed accumulations:`), all caught by those probes
  alone. Coverage counts `keep_dry_days`, `keep_dry_doubted_years`,
  `accumulations_listed`, `accumulations_listed_skipped`. The random
  networks don't draw either list, so no seed moved. What §2.4b–d leave
  open, and one disagreement, are under § Findings.

  **Still refused, by name**: any of the four dated lists that isn't a
  list of periods as §2.4c–d describe them (a water year, or a start and
  an end, each with a reason: model.md doesn't say what a run does with
  any other entry), and a listed accumulation with no catchment reading in
  it (*listed accumulations with no catchment reading in them*: §2.4d
  doesn't say what becomes of it).

  **Still refused, by name** (`rain_source_unsupported`): a named
  reanalysis fallback, the quantile map, a gauge that reports to CHIRPS
  (it needs a named fallback), a list the API would refuse (api.md
  `rainSource`: more than 100 periods, a key it doesn't list, a provenance
  that isn't exactly its four valid fields, a `gaugeInChirps` that isn't a
  boolean, a `fitReference` that isn't exactly the three fields api.md
  gives or that sits on fixed factors, and a `fallback` or `quantileMap`
  key that is there at all, `null` included, since the API documents each
  as absent or an object; what a run does with such a list isn't settled
  here, so none is compared), and periods beside the catchment's
  rainfall station, a station that is the catchment gauge, a scenario
  op or unreliable periods on the alternative gauge. Beside these,
  `unsupported()` refuses **a gauge MAP given without its source**
  (`unitRain.gaugeMapMm` with no `gaugeMapSource` of 1–600 characters):
  the API refuses it and `runModel` drops the per-unit rain setting with
  a warning, which `model.py` doesn't model (§ Findings).

## Phase 2b (not covered yet)

`model.unsupported()` names each of these, and the generator never produces
them; diff.py refuses an input that uses one. Tracked as one item in
docs/followups.md § Verification ("`verify/` phase 2b").

- the seasonal outlook's engine-only per-unit inputs (a unit's
  `rain_forecast_mm@<unit>`, `settings.unitRain.pinned`), §2.4h and §2.15,
  and the uncertainty ensemble's pinned reference factors
  (`settings.unitRain.reference.pinnedFactors`), §2.4h, and pinned station
  pairing factors (`settings.rainStations.pinnedFactors`), §2.4i;
- Reserve rule tables (and audit A1–A7), §2.9c–d;
- forecast mode (`runForecastChecked`; forecast rain as the last rain source
  *is* covered), §2.4f;
- calibration (the fit itself; the calibration statistics);
- the `demand.scale` scenario op itself (its factors, by part and dated,
  are covered as the node fields it writes), and a scenario's drought
  restriction with its EWR trigger (§2.9g; the project's rule is covered,
  § What phase 2b covers so far);
- gap-filling rain products (`settings.gapRain`: ERA5-Land and IMERG Late
  in CHIRPS' place, §2.4b *Gap-filling product*, engine ≥ 1.101.0);
- the rest of rain-source periods (§2.4e: the named
  reanalysis fallback, the quantile map, a gauge in CHIRPS, and periods
  beside a catchment station or a scenario op; fixed and fitted factors, and periods beside a gauge MAP or a
  reference gauge, are covered,
  § What phase 2b covers so far), the areal rainfall correction (§2.4g),
  the CHIRPS quantile
  map (CR-23), non-default data-quality limits (§2.10a) and the
  outlook-only settings.

## Tolerance

A column agrees when on every day `|python − engine| ≤ 1e-6 + 1e-9 × the
column's largest magnitude` (and both are blank on the same days). Both sides
are float64 but don't run the same operations in the same order, and GR4J's
stores carry a last-bit difference from day to day; in practice the largest
difference is about 1e-8 m³/day (on dam storage of up to millions of m³) and
3e-14 mm on rain, mostly under 1e-12 of the column's largest value. The
report's relative column shows `inf` where the engine's column is all zero
and Python's differs by float noise (well inside the absolute part). The tolerance is the model's own
float-noise level (model.md §6: daily balances to 1e-6 m³), not a way to
absorb a real difference. One exception: a dam's area is a power (or a
curve) of its start-of-day storage, so float noise in an empty dam becomes a
visible area (an exponent of 0.62 turns 1e-13 m³ into 4e-4 m²), and the
rain on it and its evaporation follow. On a day both sides started with a
storage within 1e-6 m³ of 0, those three columns aren't compared; the
storage itself still is, net of the water a noise area gained. That rain
can grow the noise past 1e-6 m³ over a wet spell (dense seed 206: an
exponent of 0.53 turned 8.5e-14 m³ into 1.2e-5 m³ in two days, and the next
day's area 0.03 m²). So each side carries the water its noise areas gained
(rain on the dam less evaporation on a noise day, never more than its
storage, until the dam lets it go), the next noise day is judged on the
storage net of it, and the storage column compares the net storage
(`_dam_noise` in diff.py). The water then goes on to real flows (dense 206:
it stood in for 1.28e-4 m³ of borehole pumping, and the depletion lag spread
that), so a case's tolerance is widened by exactly the water the two sides'
noise areas gained apart: Σ |Δ(rain on the dam − evaporation)| over the
noise days. It is 0 in a case without such an episode (177 of 180 station
cases; the other two under 1e-20 m³), never a fixed amount, and a real
difference is still bigger than the noise water it rides on. Likewise `ewr_binding_site` labels a day with a
charge, so on a day both sides' charge on the unit is within 1e-6 m³ of 0
(float noise either side of the attribution's 10⁻¹² cut-off: dense seed
1101, a 1e-8 m³ charge on 12 000 m³ of flow) the label isn't compared; the
charge still is.

`KNOWN_DIFFERENCES` in diff.py lists columns where the engine is known to
depart from its documentation, each with its docs/followups.md item; it is
empty, and no other disagreement is allowed.

## The mutation self-test

Agreement only means something if the cases exercise the rules. So
`test_verify.py` breaks `model.py` one documented rule at a time (407
mutants; phase 2b's 173 are listed under its features in `mutants.py`:
the daily A-pan record's 7, the demand factors by part and dated windows' 8,
land cover's 9, development during a run's 19, drought restrictions' 27,
CHIRPS fit ranges' 21, rain-source periods' 33, kept readings' 9, and
keep-dry periods', their guard's and listed accumulations' 40). Phase 1's 24 (the band-and-room order mutant went in engine 1.70.0, whose order is the one it tested): the receiver's room ignored; one
reserve pool for all rules (N6); the room without the dam's losses, or
counting what the receiver sent; no soil-water store; zero runs as recorded;
accumulations not spread, or tested over the whole run; raw CHIRPS; the
low-vs-CHIRPS median; a negative reading letting CHIRPS in; a negative
CHIRPS value read; the binding-site
tie; the seepage return; dead storage; J_int; the demand threshold; the
forecast warm-up; planting efficiencies; the PE and evaporation month lengths;
the return share; the exchange; no catchment area. Phase 2a's and later 64: a
borehole's annual cap, the depletion lag and its carried deficit, the
emergency level, supplemental boreholes before the dam, the 1 October reset;
the cap's proration, the licence months and rate, the limit-bound kind, a
full allocation's sources, its tail years and no-demand rows; the floor, the
per-unit losses, the last schedule window, the priority classes, ranks
within a class; the canal
loss, its gross-up and return unit, an off-take's hands-off flow, off-takes
of one priority sharing in bands at their keeps (engine 1.69.0), the dam
top-up, an off-take leaving its source's pass-inflow target, rules of one
priority asking only MIN(limit, need) for off-takes and dam rules (not first
capped at the free flow or water), a receiver's room shared by what the
sources gave (not by what the rules ask: the wasted room) and offered again
while a receiver fills (not one round), and a top-up's and a dam rule's room
counting a fixed release's MIN(amount, outlet) in full (engine 1.70.0); non-priority users, user returns, the priority users’ pass; the trigger's stop
level, the pump's capacity and what it must leave; the survey curve, the
outlet on a pass-inflow release, dead storage and the room for transfers on
a fixed one; the hands-off flow on a dam, its EWR flag, no River to dam on
a dam on the river (engine 1.68.0), River to dam by
month; a cap's year with no licence in force, its per-day budget and the
use outside a licence's days, a full allocation's unlicensed year, an
off-take into a capped unit sized to the whole demand (engine 1.70.0);
blank days counted however many, a reading after a blank outage kept on its
day, and the 7-day limit off by one (engine 1.70.0); a return flow above
the losses not capped at 1 − e (engine 1.71.0); a unit's own system on a
planting ignored, a crop's default system ignored, and the project's
systems table ignored for the SABI defaults (engine 1.72.0); bed losses left
in the river, uncapped, a priority claim not grossed up for them, and the
priority requirement crossing a reach whole (engine 1.75.0); a base-flow
loss not capped at the runoff, the gain left out, and the split reading the
runoff before them (engine 1.86.0). Per-unit
rain's 21 (engine 1.78.0): the units' records used with the setting off; a
unit's inflow as natural × share; `catchmentAreaKm2` kept; no land unit
refused; the catchment's series weighting every unit alike; a unit's
warm-up cycling the forecast tail; a record of blanks picking rule 1; a
unit's negative gauge value read; CHIRPS before the gauge × the MAP ratio;
either factor unclamped; the MAP period ignored, or used however few its
years; incomplete years counted; a unit's
CHIRPS without a MAP raw; rule 1 skipping the unit's CHIRPS, rule 2 never
reaching it; G with the CHIRPS infill, or a negative G letting the CHIRPS
in; the catchment's rain filling a gap × 1. The reference gauge's five:
the clamp, 89 shared days, no 50 mm test, a no-data code read, a reference
without land setting the factors. Issue #500's 17: no k_unit, k_unit from
raw CHIRPS, k_unit unclamped, the year minimum at 9 or 11, CHIRPS averaging
0 mm levelled by the old fallback (with and without a reference) or only
unusable with a MAP, a CHIRPS-GEFS forecast at the MAP ratio, an uploaded
one levelled too, a unit's gauge read as recorded or its accumulations not
spread, the catchment's missing periods blanking a unit's gauge, a unit
gauge without CHIRPS checked against none, the reference fit reading the
gauge as stored, and it keeping the catchment's or a unit gauge's
accumulation windows. Rainfall stations' 31 (engine 1.91.0, one added on 1.96.0, six more on 1.105.0 and one dropped): the MAP ratio
unclamped, or 1 whatever the MAPs, `scaleToMap` false ignored; gap days ×
the MAP ratio too, or on raw CHIRPS; a unit's last gaps dry rather than the
catchment forcing; `correctAgainst` ignored; the pairing's five years at 4
or 6, its windows kept, its complete years leaving a spread window's days
out (before RS6), a month without the 50 mm test, a factor unclamped;
the pairing without × r, on the CHIRPS at the station rather than the
area's, or one per station shared by every area; the patching priority
ignored, out of order, a patch station at the main station's ratio, or
read × 1 without a MAP under scaling (issue #612; the mutant pairing a
station without CHIRPS at it with the catchment's went, since the pairing
no longer reads the CHIRPS at the station); unreliable
periods read, the checks skipped, a negative value a reading; every station
given the catchment's dated lists, the catchment gauge's station without
them, or checked against the CHIRPS at it; the catchment's station ignored;
the catchment MAP an unweighted mean, `catchmentMapMm` ignored; the run
window from the stored record, or counting CHIRPS a refused pairing doesn't
correct; rule 2 dividing by `gaugeMapMm`, or by the station MAP without r,
or applying without the station's MAP; the reference fit keeping the
station's windows. The EWR split's 2 (engine 1.94.0): the natural MAR
split ignored, and its MAR taken over every day rather than the complete
water years. Calibration locations' 8 (§2.10n, engine 1.106.0, issue #555;
locations from 1.110.0, issue #659; `model.py` `location_params`, cases
from `generate.py` `add_calibration_zones` and `add_calibration_locations`,
coverage `zone_units`): a zoned unit run on the catchment's parameters, an
unticked row still applied, a zone's out-of-bounds parameters used as they
are, a unit's zone taken nearest the outlet rather than the first ticked
location on its way down, a borrowed unit (Parameters from) ignored, the
nearest rule taking the location nearest the outlet rather than the fewest
hops up, a legacy inner site's rows at or below it still used, and the
exchange series written on the catchment's X2 alone. River off-takes sized
by a diversion curve's 10 (§2.6a, engine 1.113.0; `model.py`
`diversion_curve` and `diversion_share`, cases from `generate.py`
`add_diversion_curves` and the probe `diversion-curve-canal`): the
canal's capacity ignored, the largest share ignored, the exponent's sign
flipped, x read in m³/day whatever its unit, L/s taken at the m³/s factor,
the natural flow never read, the share taken of the natural flow rather than
the river at the off-take, the natural flow without the units above, the
share a fraction rather than a percent, and a curve rule taking a share of
its destination's need. Splits and a maximum or a formula by month's 15
(§2.6, §2.6a, engine 1.114.0; `split_transfers`, `diversion_curves`, the
probes `split-40-60-canal`, `split-demand` and `monthly-formula-mix`): the
shares ignored on the rates, the daily cap, the monthly rates, the curve's a
and largest share or the largest share alone; everything to the first
destination; a demand-sized split's pieces sized to their own destination's
need, or each asking the whole need; a split adding up to less than 100 % or
naming a destination twice run as written; a formula month read as a
maximum; a maximum month taking nothing; the calendar month's index read
for the water year's; January's curve in every month; and an incomplete
month read as a maximum rather than the rule taking nothing. Each mutant must disagree with the engine somewhere on the examples,
the probes and the first 12 random and 12 dense networks (the dense ones and
five coverage probes reach the phase-2a rules a random network rarely
does). A new rule added to `model.py` gets a mutant; a mutant that passes
means the cases need one that reaches it.

## Findings

Phase 1, 2026-09-30 (engine 1.36.0): the examples, the probes and 750
random networks (seeds 1–150 and 1000–1599) agree on every compared column
(49 column kinds; largest difference 9e-9 m³/day). No engine behaviour
departs from its documentation in phase 1, so `KNOWN_DIFFERENCES` is empty.

Phase 2a, 2026-09-30 (engine 1.53.0): the examples, the 12 probes, 800
random and 800 dense networks (seeds 1–400 and 1000–1399 of each) agree on
every compared column (71 column kinds and the three allocation summary
parts; largest difference 6e-6, a dam area in m², 5e-11 of its column's
largest value) except on four networks, all one engine departure, **fixed in
engine 1.57.0** (erratum ER-12; the harness now allows no known case):

- **A float-noise demand switched on a dam-target borehole** (§2.7d). The
  docs say a primary or emergency dam-target borehole pumps only while the
  dam is drawn for demand, Dr > 0 to within 10⁻¹² × D. The engine switched
  it on for a rounding residual: random seed 1343, a crop requirement of
  1.4e-14 m³ left by the soil-water store (D = 1.4e-12 m³ at e = 0.01), and
  the emergency borehole pumped 495 m³ into its 495 m³ dam (Python: 0);
  dense seed 86, off-take water arriving at 980.5862268744551 m³ against a
  demand of 980.5862268744552 m³, and it pumped 1 590 m³ (dam 3 189 vs
  1 599 m³ after). The same noise demand made a day of `limitBound` read
  two ways (random and dense seed 145: 198 days vs 199 in water year 2010).
  Fixed at the source: rain within 10⁻¹² of the need covers it (§2.3, so no
  noise requirement arises), the switch judges the rest against the day's
  full demand, off-take water included (§2.7d), and §2.12a now states
  `limitBound`'s noise floor (a deficit of 10⁻⁹ m³ or less on a demand under
  1 m³ doesn't count), which `model.py` follows.

- **The summary's `limitBound` summed the year's use again** (engine
  1.40.0–1.126.1; §2.12a). Dense seed 3021 (outside CI's seeds 1–200, found
  by a wider sample): one farm used up its surface volume on 5 April 2002
  and went short on each of the 179 days to 30 September, its room column
  at exactly 0. The Python counted 179 volume days, the engine 32, every
  daily column agreeing. The engine's summary didn't read the room the run
  had applied: it summed the year's use again from the supplied and
  groundwater columns, came 2.4 × 10⁻⁹ m³ short of the budget, and so found
  a "room" the farm hadn't taken on every later day inside the months of
  use (the May days, outside them, have a limit of 0 and counted). Fixed in
  the engine (the summary reads the run's own room and left columns, as its
  `allocations` self-check always did, which failed on this run); §2.12a
  says so. `model.py` was right and is unchanged. The seed is the first
  named regression network (`regress-dense-3021`, § Running it).

Two more disagreements were the harness's own, fixed here: Python kept the
factor of the year a forecast tail starts in on the tail's days in the next
water year (the docs meant that year's tail days only; now written into
§2.12a), and a noise-level storage in an empty dam showed as an area, and a
noise-level charge as a binding site (§ Tolerance). With the engine 1.57.0
fix, `model.py` also treats a forecast tail that starts on 1 October as
starting a part year of its own (no historical days to fit on), as the engine
does and §2.12a now says.

Per-unit rain, 2026-10-09 (engine 1.78.0): the examples, the 25 probes and
400 random and 400 dense networks (seeds 1000–1199 and 1–200 of each) agree
on every compared column (largest difference on the new columns 4e-9
m³/day on `runoff_natural` and 6e-14 mm on `rain_unit`). No engine behaviour departs from §2.4h.
Two points §2.4h didn't settle, both now written into it from the engine's
output (rows `unit-rain-map-period` and `unit-rain-no-land-unit` below):

- **A CHIRPS mean annual rain of 0 mm.** §2.4h said "with no complete year,
  the next sub-rule applies"; complete years that all read 0 mm left the MAP
  factor as unit MAP ÷ 0. The engine treats them as no complete year (the
  §2.4b factors, else raw, with a warning); a 0 mm year among rainy ones
  still counts in the mean.
- **Per-unit rain with no land unit.** §2.4h makes the catchment area the
  land units' areas summed with `catchmentAreaKm2` ignored, which with no
  land unit is 0, a run §2.4a refuses. The engine instead runs GR4J on the
  catchment rain over `catchmentAreaKm2`, as if the setting were off, with a
  warning. Python now does the same; a judgement call for the docs' owner,
  not a defect.

Points the docs left open, settled from `runModel`'s outputs (a probe each)
and written into docs/model.md:

| Probe | What the engine does | Where documented |
| --- | --- | --- |
| `band-and-room` | Engine ≥ 1.70.0: within one priority the source's reserve bands come first (pro rata to what each rule asks), then the receiver's room, pro rata to what the sources gave, in rounds while a receiver fills. Before 1.70.0 the room came first (pro rata to MIN(limit, the rule's free water)) and the bands after, which this probe pinned then | §2.6 |
| `room-while-sending` | A receiver's room is counted from yesterday's storage: what it sends at a lower priority the same day doesn't make room | §2.6 |
| `accumulation-window-run` | An outage reading's run test reads CHIRPS over the outage's last 92 days, not the whole outage (up to engine 1.83.0 a zero run's window; since 1.84.0 zeros are no run and a window's run is at most 7 blank days) | §2.4d |
| `low-vs-chirps-median` | The usual low-vs-CHIRPS ratio of an even number of years is the mean of the middle two | §2.10a |
| `negative-reading` | A negative catchment reading is a reading: it blocks the CHIRPS fallback, shows as recorded in `rain_final`, and runs as 0 mm | §2.4b |
| `zero-catchment-area` | A run with no catchment area (farm areas summing to 0 and no `catchmentAreaKm2`) is refused | §2.4a |
| `binding-site-tie` | A tie between two sites' charges goes to the more downstream site (already documented; pinned) | §2.7b |
| `forecast-tail-warmup` | The warm-up cycles the historical days only, never a forecast tail (already documented; pinned) | §2.4a, §2.4f |
| `full-allocation-tail-new-year` | Under a full allocation, a later water year a forecast tail runs into is a part year of its own, scaled over its tail days; only the year the tail starts in keeps its historical days' factor | §2.12a |
| `unit-rain-map-period` | A unit's CHIRPS whose complete years read 0 mm (a mean annual rain of 0) isn't levelled by its MAP: the §2.4b factors, else raw. A 0 mm year among rainy ones counts in the mean | §2.4h |
| `unit-rain-no-land-unit` | Per-unit rain with no land unit runs GR4J on the catchment rain over `catchmentAreaKm2`, with a warning, rather than refusing a zero area | §2.4h |
| `scaled-no-demand-tail-year` | A no-demand year's `scaled` row lists the volume registered over the days it is scaled on: its run days, the historical days of the year a forecast tail starts in (engine ≥ 1.57.0; before, that year listed k × demand = 0) | §2.12a |

Coverage probes (rules the docs settle, which the random networks rarely
reach in a way a mutant would show): `trigger-hysteresis` (the trigger rule
keeps pumping until the stop level, §2.7e), `junior-user` (a non-priority user
leaves the priority users’ requirement, §2.7c), `priority-user-fixed-restriction`
(a Priority user's fixed restriction %, engine 1.86.0, issue #523 B3, changes no
daily series without a drought restriction rule: it acts only in the curtailment
table and under the rule, both outside this cross-check, §2.7c) and `offtake-keep-bands` (off-takes
of one priority share the flow in bands at their keeps, so a sibling without
a hands-off flow doesn't let the others take below theirs, §2.6a, engine
1.69.0), `offtake-release-keep-and-floor` (an off-take leaves its source's
pass-inflow target in the river, and a top-up into a dam near its dead
storage counts its fixed release in full, §2.6a, engine 1.70.0, issue #90
Q26/Q27), `dam-rules-rationing-and-release` (two dam rules of one priority
share a dam running dry 3 : 1 by their limits; a dam rule's room into a dam
near its dead storage counts its fixed release in full; an empty source
beside a full one into one receiver, the full one filling the room; one
source into three receivers whose rooms fill one after another, its water
offered again twice: §2.6, engine 1.70.0, issue #90 Q25/Q26),
`outage-reading-set-aside` (a 30 mm reading after 150 blank days is set aside and CHIRPS fills its day, §2.4d, engine 1.70.0, issue #90 Q31)
and `short-blank-run-window` (7 blank days after 4 zeros are still a run, so the
reading is spread over the 7 blanks only, engine 1.84.0, issue #523 A2; its mutants
move the limit by one and count the zeros too), `flagged-zero-run-outage` (a
40 mm reading after a 200-day zero run §2.4c flags and fills: the flagged zeros
read as blank, so it is an outage and the reading is set aside rather than
kept beside the run's CHIRPS fill, engine 1.84.0, issue #523 A2, provisional;
its mutant lets the flagged zeros end the run), `unit-rain-forecast-warmup`
(each unit's warm-up cycles its historical days only, §2.4h, §2.4f) and `unit-rain-rules`
(§2.4h: one farm per point of the forcing rule, with gaps that walk each
chain to its end, a clamped MAP ratio, a negative catchment reading on a
gauge-MAP unit's wet CHIRPS day, a MAP period holding five of six complete
years, a record of no-data codes only, a farm without area, a forecast tail
and a `catchmentAreaKm2` that is ignored), `unit-rain-reference` (§2.4h
*Reference gauge*: a month with exactly 90 shared days and one with 89, a
month under 50 mm of CHIRPS, a clamped month, a no-data code on the cell, a
clamped MAP ratio, a unit without a MAP, a gauge unit's gaps filled from its
levelled CHIRPS; mutants move the day minimum by one, drop the 50 mm test,
the clamp and the MAP ratio) and `unit-rain-reference-not-land` (a reference
farm without area: each unit's CHIRPS levelled as without a reference).

`forecast-member-rescaled` (issue #620 step 6, model.md §2.15d): a member of the forecast-conditioned outlook is an ordinary run, its `rain_forecast_mm` the record's own days rescaled month by month (× 1.5, × 0.4, × 0); nothing else of that outlook is mirrored here.

`calibration-locations-nearest` and `calibration-locations-legacy-site` (issue #659, model.md §2.10n): on a Y with the outlet unticked and the rest rule `nearest`, a unit joining the outlet takes the nearer of two weirs one hop up by name, a unit joining below a third weir takes that one (the nearest on its own river), and a unit borrows a weir's parameters it doesn't drain to; and settings from before 1.110.0 with the site at an inner gauge, whose ticked row below the site is left out as engines before left it out. Written from §2.10n; the engine agreed on first run.

`calibration-zones-nested` and `calibration-zones-no-exchange` (issue #555, model.md §2.10n): ticked gauges one inside the other under Per unit, so a unit takes the first ticked gauge on its way down, not the one nearest the outlet; an unticked row that changes nothing; and the exchange series written for a zone's X2 though the catchment's is 0, and not written when every applied zone's X2 is 0 too. diff.py only notes a series the engine alone writes, so the mutant for that rule has python write it whatever the zones' X2.

Future climate, 2026-10-29 (engine 1.107.0, issue #621, model.md §2.17): `model.py` applies the `climate.delta` scenario op as §2.17 states it (`apply_climate_delta`), and a case may carry verify/'s own field `scenarioOps`, which `run_engine.ts` applies with the public `applyScenario` (any problem refuses the case) and `model.py` itself; only `climate.delta` is modelled (`unsupported` names any other op). Four probes: `climate-delta` (a dam, a crop and the EWR on fourteen months, a CHIRPS-filled gap and a no-data code, the A-pan row under pan × A-pan), and the probes `unit-rain-rules`, `station-units` and `daily-et0-monthly-pe` under the same factors (`climate-delta-unit-map`, `-stations`, `-monthly-pe`: rule 3's level moving with the MAPs' annual factor while rule 2's and the stations' MAP ratios don't, a monthly PE row and the daily reference ET). Written from §2.17 alone, all four agreed with the engine on every compared column at the first run; four mutants (the MAPs left alone, the rain factors read by water-year month, the A-pan row's months unshifted, the annual factor a plain mean) are each caught.

Reference gauge, 2026-10-10 (engine 1.80.0): the examples, the 27 probes and
30 random and 30 dense networks (seed 1000) agree on every compared column,
written from §2.4h's text alone; `test_verify.py` with its six new mutants
passes. Nothing in §2.4h *Reference gauge* needed a probe to settle.

Issue #500's decisions, 2026-10-12 (written ahead of the engine change, on
branch `test/500-verify`, then checked on `feat/500-unit-rain`):
`model.py` follows the decision table (§ What per-unit rain covers),
`generate.py` adds them on a stream of their own, and nine probes pin them.
Against engine 1.85.0 on 2026-10-12, after the three readings above were
settled: the examples, the 37 probes and 100 random and 100 dense networks
(seed 1000) agree on every compared column (85 column kinds, one case
refused by both sides; largest difference 3e-14 mm on `rain_unit` and
2e-9 m³/day on `runoff_natural`). The networks reach every new rule
(unit-days or units, in how many networks): k_unit from a MAP 68 (36),
unusable CHIRPS 35 (30), CHIRPS-GEFS forecast days levelled 114 (9), unit
gauge days set aside 391 (12), unit gauge accumulation windows 4 (4),
reference fit days the checks left out 2 502 (21), of them in a window 2
(2). The non-engine tests pass (`test_verify.Generator`, `Gr4jPieces`).
The cross-check found no engine departure from the decisions; the three
disagreements were this harness's readings of points the decisions left
open.

| Probe | What it pins |
| --- | --- |
| `unit-rain-reference-kunit` | k_unit = clamp(unit MAP ÷ mean annual CHIRPS × f): over the ten MAP-period years when there are ten (p), every complete year with nine (q), the factors alone with no complete year (n), unusable CHIRPS under a reference (z), k_unit clamped to 0.25 (t), the reference unit levelled to its own MAP (r); a clamped (May) and a defaulted (June) month |
| `unit-rain-chirps-driver-reference`, `-bias`, `-none` | CHIRPS as a unit's driver (§2.4h, engine 1.114.0) under a reference gauge, under the catchment's §2.4b factors, and with no point record: raw never corrected (a, with a gauge of its own, not read; d without a MAP; e with k_unit clamped), bias-corrected with a MAP (b: f × k_unit, §2.4b × k_unit, or raw × k_unit) and without one (c), and a unit not set (r) |
| `unit-rain-unusable-chirps` | Without a reference, CHIRPS averaging 0 mm is skipped: rule 3 with a MAP (c3) and without one (c0) run on the catchment's rain, a unit gauge's gaps (c1) fill from it |
| `unit-rain-forecast-gefs` | A CHIRPS-GEFS forecast under a reference: × f[month] × k_unit on units with usable CHIRPS (two months' factors), × the MAP ratio on a unit without CHIRPS and one whose CHIRPS is unusable |
| `unit-rain-forecast-gefs-noref` | The same without a reference: × rule 3's levelling (MAP factor, or the §2.4b factor without a MAP) |
| `unit-rain-forecast-other` | An uploaded forecast (`'other'`) keeps × the MAP ratio |
| `unit-rain-gauge-checks` | A unit's own gauge: a flagged wet-season zero run filled from its CHIRPS (kept at 0 where CHIRPS ≤ 2 mm), an accumulation spread over its blanks |
| `unit-rain-gauge-catchment-settings` | A catchment's listed missing period doesn't blank a unit gauge's days (u1); a unit gauge without CHIRPS of its own is checked against the catchment's (u2: a run day at 1 mm keeps its 0) |
| `unit-rain-reference-checked` | The reference fit leaves the catchment gauge's set-aside zero-run days and its accumulation window out |
| `unit-rain-reference-unit-gauge-checked` | The same with a unit's own gauge as the reference, and that unit's filled days on its levelled CHIRPS |

Rainfall stations, 2026-10-24 (engine 1.91.0, written from §2.4i on branch
`feat/553-rain-stations` while the engine landed beside it): the probes
and the station networks of random and dense seeds 1–259 (170 cases) agree
on every compared column. Three points were settled from the engine's
output, one of them an engine fix:

- **The run window under the catchment's station** ("follows the station's
  record in the gauge's place") is the first to the last day the catchment
  rain has a value: a checked station day (not a blank, set-aside or
  unreliable one), a corrected CHIRPS day (none when the pairing is
  refused) or a forecast day. This harness first took the stored records'
  spans (random seeds 4, 5 and 12; probe `station-catchment-window`). Now
  in §2.4i.
- **Which CHIRPS the catchment gauge's station is checked against**: the
  catchment's `rain_chirps_mm`, as today's run checks that record, not the
  CHIRPS at the station (random seed 4: a 193-day zero run whose cell reads
  0 kept 13 days dry, the 13 where the catchment CHIRPS reads at most 2 mm;
  probe `station-catchment`). Now in §2.4i.
- **The §2.4h reference fit under the catchment's station** (resolved, an
  engine fix). §2.4i said every reader of the catchment rain sees station
  × r and the stored gauge isn't read; the first engine 1.91.0 still fitted
  a `rain_catchment_mm` reference gauge on the stored, prepared gauge
  (dense seed 20: April 235 ÷ 1 644 mm, the stored gauge's sums, against
  339 ÷ 1 644 on the station; probe `station-catchment-reference`, where a
  unit's rain differed by up to 27.4 mm a day). Fixed in the engine
  (86b2b80dc, fitting on station × r), and with it rule 2's MAP ratio now
  divides by the station rain's level, station MAP × r, not `gaugeMapMm`
  (3e949975f; probes `station-catchment-rule2` and `-no-map`).

Engine 1.96.0 (engine-audit.md RS6, provisional) counts a pairing's
complete years on the station's record as the forcing reads it, so a spread
accumulation's days count as read; the factors still leave the window out.
`model.py` follows model.md § Accumulations and complete years, and station
E of `station-pairing-refused` (one accumulation in 2014) moved from refused
to fitted; `station-pairing-as-recorded` keeps a window-broken year refused.

§2.4i also said a negative value is a no-data code "as in §2.4b", where
§2.4b reads a negative catchment reading as a reading; it now says a value
below 0 is a gap in a station's record and no CHIRPS in an area's.

Phase 2b, 2026-11-01 (engine 1.110.0), one feature at a time (§ What phase
2b covers so far), each on its probes and 12–30 random and 12–20 dense
networks:

- **The daily A-pan record** (§2.3a): agrees on every column. One point the
  docs left open: which days and which pan coefficient "no evaporation, no
  run" reads the record on. `runModel` counts a value above 0 on a run day
  (a record wholly before the run is refused, probe
  `apan-daily-outside-run`) with a pan coefficient above 0 in *any* month,
  so a record whose values above 0 fall only in months with a coefficient of
  0 runs on a PE of 0 every day (probe `apan-daily-no-pet`). That is the
  settings-level check Settings shows (`hasPotentialEvaporation`), and the
  case needs a coefficient of 0 in exactly the record's months, so it was
  written into §2.3a as the rule rather than changed in the engine.
- **Demand factors by part and dated demand factors** (§2.3 item 4a):
  agree on every column, nothing left open by the docs.
- **Drought restrictions weren't refused** (a harness gap, not an engine
  one): `unsupported()` didn't name `settings.droughtRestriction` (§2.7i),
  so an input carrying the rule would have run in `model.py` without it and
  disagreed rather than being refused. It is named now
  (`test_drought_restrictions_are_refused`, since renamed `test_drought_restrictions_are_in_scope`: modelled 2026-11-25, § What phase 2b covers so far).
- **Land cover** (§2.5a): agrees on every column. Two points the docs left
  open, settled from `runModel`'s reductions (q backed out of a day above
  the threshold, LOW_u from a day below it) and written into §2.5a: Q75 is
  linear between ranks (position 0.25 × (n − 1) of the ascending historical
  natural flow; probe `land-cover-q75`, 38 days, where the nearest-rank
  readings differ), and "patches covering more than the unit" means their
  condensed areas, scaled together to Σ f = 1 (unit b of the probes: areas
  6 km², condensed 5.5 km² on a 4 km² unit; scaling by the areas would give
  a low-flow share of 0.546, the engine's is 0.5955 = (5 × 0.6 + 0.5 ×
  0.55) ÷ 5.5).
- **Development that changes during a run** (§2.7g): agrees on every column
  once four points §2.7g left open were read the way `runModel` does, each
  settled from its outputs and now written into §2.7g: a dam that starts a
  day above its shrunk capacity has its full-supply area (dense seed 8: an
  exponent of 0.98 put Python's area at 75–78 m² against 71 m², the full
  area); the `dam_capacity` column is written only when k can differ from 1
  (dense seed 8: a dam in service since before the run has none); on a day
  with no capacity a `trigger` rule reads the empty dam's level, 0, against
  its levels at the entered capacity, so it switches to the river under any
  trigger above 0 (dense seed 110: 22 237 m³ a day from the river against
  Python's 0) but never under a trigger of 0 (random seed 88: Python's
  first reading, river first on such a day, took 2 448 m³ a day the engine
  leaves in the river), while run of river on a unit with an entered dam stays river first
  (dense seed 8, a dam filled with sediment); and under a full allocation a water year wholly before
  `abstractionFrom` is scaled to 0 and listed with 0 m³ even when no
  allocation is in force (dense seed 123, 20 days of September 2010). A
  fifth point came up in CI's 200 random networks: on a day with no
  capacity an emergency borehole keeps its own step, after the supplemental
  ones, and its level reads the empty dam the same way, so it pumps unless
  its level is 0 (random seed 50: a silted dam's emergency borehole, first
  by id, took the 24 m³ a supplemental one pumps in the engine, its
  depletion factor 0.82 against 0.51 putting 7.6 m³ a day less in the
  river); Python had run it as supplemental, in id order. The
  last was first taken for an engine departure from §2.12a's "a year with
  none in force keeps its modelled demand"; checking whether it was one,
  the engine's `fullAllocationFactors` comment was read, which says a year
  wholly before the date "asks for none", so the independence rule was
  broken for that one point: the behaviour itself is what the outputs show
  (factor 0, the row), and the demand is 0 either way. No engine change.
- **A river abstraction under a cap beside a dam that sends water out of
  the catchment** (§2.7j, §2.12a, engine-audit.md X1; a harness bug, found
  by CI's dense seed 174 on 2026-11-03): §2.12a says water a unit's dam
  rules send out of the catchment is surface use settled before the unit's
  own sources, which share what it leaves. `model.py` took it off the room
  its draws used but not off the room its river abstractions share, so a
  demand object on the river took the day's whole rate (388.8 m³ against
  the engine's 39.3 m³, after the rule's 349.5 m³ out) and the unit used
  25 851 m³ of a 25 805 m³ volume. Fixed in `model.py`; probe
  `transfer-out-of-catchment-cap-river` and a mutant. No engine change.

CHIRPS fit ranges, 2026-12-25 (engine 1.126.0; § What phase 2b covers so
far): the 23 `chirps-fit-ranges-*` probes (14 at first, nine after a
review), 12 random and 12 dense networks
(seeds 1–12), 40 of each from seed 1000 and 100 of each from seed 2000
(99 of those 280 running on listed ranges) agree on every compared column. No engine behaviour departs from
§2.4b. What §2.4b left open, each settled from `runModel`'s output and now
written into it:

- **How near a range is** to a year outside it: years to the range's
  nearest end, the later range on a tie, whatever the order of the list
  (probe `chirps-fit-ranges-nearest`).
- **"The factor for that month over all the listed ranges together"** when
  that fit is short too: the all-ranges fit's own month factor with its 90
  days and 50 mm, else its pooled factor, else none (probes `-record`,
  `-record-pooled`, `-short`, `-off-record`: a range no year of the record
  falls in still fills the years nearest to it, with those factors).
- **The accumulation check** (§2.4d) reads CHIRPS × the day's own range's
  factors (probe `-accumulation`: a 50 mm reading that is an accumulation
  at its range's 3 × and would not be at the whole record's 1.8 ×).
- **A list the API would refuse** (api.md: a `400`) handed straight to a
  run: `model.py` first refused the run, and the engine ran all four
  probes. It ignores a bad range on its own with a warning (years backwards
  or fractional, a reason of nothing or spaces, a year shared with a range
  listed before it, so the first listed of two overlapping ranges is used)
  and, with none left, fits the whole record (the eight `-invalid-*`
  probes). A review then found the rule still short of the engine's: a
  usable range is exactly one the API accepts, so years outside 1800–2200,
  a reason over 500 characters or not text, an extra field, an entry that
  isn't an object and every entry past the first 100 are ignored too, and
  a setting that is neither `'all'` nor a list is the whole record.
  `model.py` had used a range of 1700–1750 (no factor, raw CHIRPS) where
  the engine fits the whole record. Eight more `-invalid-*` probes and
  `-reason-500` (a reason of exactly 500 characters is usable) pin each
  from `runModel`'s output; §2.4b now lists them, citing api.md.

Rain-source periods with fixed factors, 2026-12-25 (engine 1.126.x; § What
phase 2b covers so far): written from §2.4e, the two probes and random and
dense seeds 1–12 (11 of those 24 networks carrying periods: 19 periods,
4 755 series days, 1 383 period days the series lacks; that run still drew
periods beside a gauge MAP and a reference gauge, since put out of scope,
so fewer networks carry them now) agree on every compared column. No engine behaviour departs from §2.4e. Two points §2.4e
left open, each settled from `runModel`'s output on probe
`rain-source-periods` and now written into §2.4e:

- **A negative value of the alternative series** is no reading: the day
  falls through to CHIRPS × the §2.4b factor (20 March 2014: the engine's
  4 mm, CHIRPS 2 mm × 2.00, where `model.py` first ran −1 mm × the factor
  as a reading, as §2.4b reads a negative primary reading). The run's
  period warning counts it among the series' gaps.
- **A flagged zero run that goes on after a period** (June 2014 to February
  2015 around a period ending in December): the checks read the record as
  stored, so the run is flagged whole and its 59 days after the period are
  set aside (47 filled from CHIRPS, 12 kept dry at the threshold). The
  engine agreed with `model.py`'s reading at the first run.

The probe's first version set `unitRain.gaugeMapMm` without
`gaugeMapSource`: `runModel` then ignores the per-unit rain setting with a
warning, and `model.py` applied rule 2. That is an input the API refuses
(a gauge MAP needs its source), not a §2.4e point; the probe no longer
sets a gauge MAP (periods beside one are out of scope for now). `model.py` still runs such a setting where the engine drops it,
and `unsupported()` doesn't refuse it (not fixed here; the generator
always sets the source). Not settled here, so still refused: what a run
does with a period list the API would refuse.

**The run window under a period** (a harness bug, found by CI's dense seed
144 on 2026-12-25, the first of 536 cases to reach it; seeds 1–12 had been
too thin): `model.py` ended the run on 27 May 2006, the engine on 25 May.
The gauge's record ends on 27 May inside a period that runs to 30 July; the
alternative series ended in November 2005 and the forecast on 25 May, so
the last two days hold only gauge readings the period never uses. §2.1
ends the run on the last day with rain the model can use, and §2.4e says
the primary reading inside a period is never used, so the engine is right:
`model.py` had kept counting the gauge's days inside a period for the
window. Fixed in `model.py`; the same reading of §2.1 settles the point
left open above (a value below 0 in the alternative series, no reading,
doesn't hold the window either), and the engine's output on the two new
probes agrees: `rain-source-window-alt-past-period` ends on 31 July 2015,
the alternative series' last day inside the period, not its last day
(10 August), and `rain-source-window-gauge-past-alt` on 9 August, before
the series' −1 mm on the 10th and the gauge's readings to 30 September.
Both are now written into §2.4e. Three mutants (the window following the
alternative series outside its periods, the gauge's readings inside a
period, a negative value of the alternative series) are each caught, and
the seed is a named regression (`regress-dense-144`). After the fix the
four rain-source probes, random and dense seeds 1–60 and the two named
regressions (126 cases) agree on every column.

`unsupported()` did not name `settings.gapRain` (§2.4b *Gap-filling
product*), which `model.py` doesn't model, so an input with it would have
been compared without it. It is refused now; the generator never draws it.

The rest of §2.4e within reach, 2026-12-26 (engine 1.126.x; § What phase 2b
covers so far). No engine behaviour departs from the docs: each of the five
new probes agreed on every compared column at its first run.

- **A gauge MAP without its source** (the point left open above) is now
  refused by name by `unsupported()`, with a test
  (`test_gauge_map_without_its_source_is_refused`): no probe or generated
  network gives one.
- **Periods beside a gauge MAP or a reference gauge.** §2.4h says rule 2's
  gauge rain and the reference fit's checked rain are the prepared
  catchment rain "after … rain-source periods, before the CHIRPS infill".
  `model.py` had read only the gauge's own days as gauge rain; written as
  the text says, a period's series day is gauge rain and a period day the
  CHIRPS fallback fills is not. `rain-source-gauge-map` shows both on unit
  b (its own CHIRPS reads 9–11 mm, the catchment's 1–2.5): on the period's
  days it runs on the alternative gauge × factor × 2, and in March 2014,
  where that gauge is blank, on its own CHIRPS. `rain-source-reference`
  shows the fit moving with the period's thirteen months and leaving its
  two blank months out. Six mutants (the gauge alone, the fallback as
  gauge rain, the gauge's own reading inside a period, each for rule 2 and
  for the reference fit) are each caught. The two older rule 2 mutants on
  the same line were moved onto its new text and are still caught.
- **Fitted factors.** Written from §2.4e's formula and §2.4b's minimum
  sample. Read from the text, not settled by it, and agreed by the engine
  on the probes: the pooled ratio needs the same 90 days and 50 mm as a
  month's own (`rain-source-fit-thin`, 83 shared days: no month has a
  factor, the period stays, and its gauge readings are still never used);
  a month's own ratio at exactly 90 shared days is fitted (April and June
  of the reference era); the catchment side leaves out a low-vs-CHIRPS
  year and another period's days. Eleven mutants, each caught.
  Those four points, and the pooled sample at exactly 90 days, are pinned
  since (same day, engine 1.126.x): §2.4e now states the pooled ratio's minimum
  sample, the run window in a month without a factor (it doesn't follow
  the alternative series there), a ratio of 0 (the period's: no factor;
  the reference era's: 0.25), the trusted days when accumulations run as
  recorded (the windows stay out) and a `provenance` on a fitted period
  (the period is dropped; `model.py` had refused it by name and now drops
  it too). The engine agreed with `model.py`'s reading on each of the five
  new probes at its first run. Four of the behaviours were judged sound
  before they were written down (the reasons are in §2.4e); the fifth, the
  reference era's ratio of 0 giving 0.25, was not: it is written down as
  what the engine does today, provisional, for the client's hydrologist to
  confirm (§2.4e). Seven mutants, each caught, and an eighth since for the
  pooled ratio's 50 mm alone (`rain-source-fit-pool-mm-under`).

The random networks draw only usable lists. A unit's own gauge and a
rainfall station run their §2.4c–d checks with the same setting; no probe
pins that on its own (the dense networks reach it).

**Keep-dry periods and listed accumulations** (2026-12-26). `model.py`'s
first version, written from §2.4b–d, agreed with the engine on all 19 of
the first `dated-*` probes. Trying the points the text leaves open on
`runModel` then showed:

- **Disagreement, open: the guard and a year without CHIRPS.** §2.4b leaves
  "the water years of the kept days" out of the fit whole. The engine
  counts only the kept days that have a CHIRPS reading
  (`keptDryChirpsOver` in `rain.ts`), so a doubted run from August to
  December 2014 whose CHIRPS is blank until 1 October leaves water year
  2014 out and 2013 in. By the documentation the engine is wrong. It is
  not changed here (it moves factors), so no probe holds it; `model.py`
  keeps the documentation's reading
  (`test_doubted_keep_dry_years`), and a case that reaches this will
  disagree.
- **Settled from `runModel`, not from the text**: "an earlier listed
  window" is the earlier by date, not by its place in the list (`dated-listed`);
  a kept day inside a listed window is spread, so the guard doesn't count
  it (`dated-listed-in-keep-dry-guard`); a record too short for a
  climatology has no usual annual rain, so the guard's limit is 50 mm
  (`dated-keep-dry-short-record`). These three aren't independent evidence
  that the engine is right, only pins.
- **Open for the hydrologist, a pin and not evidence**: §2.4e doesn't say
  whether the guard reaches a fitted rain-source period. The engine keeps a
  doubted year in the catchment side of the period's fit, and
  `dated-keep-dry-rain-source-fit` and its mutant pin that; if the answer
  (#953) changes the engine, the probe changes with it.
- **Not said, and agreed without a probe**: a negative reading adds nothing
  to a listed window's total; a window whose last day is blank but which
  holds another reading is spread; a window may run past either end of the
  record.
- **Not said, refused**: a listed window with no reading. The engine
  ignores it with a warning, yet still skips a later window that overlaps
  it, where a window skipped for overlapping bars nothing.
- **A harness bug**: `model.py` read a negative CHIRPS value (−9999) as
  rain on a gap day. §2.4b says it is no reading; the engine was right.
  Probe `negative-chirps` and a mutant.
