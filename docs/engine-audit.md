# Engine soundness audit (2026-09, engine 0.4.0)

[engine-review.md](./engine-review.md) checked that `packages/engine` is
**faithful** to the b023 workbook. This audit asks a different question: is each
algorithm **physically and hydrologically sound**? The operator's decision is
to **replace outright** any workbook algorithm that is wrong. The engine no
longer has to reproduce the workbook, and there is no "workbook-compatible"
mode. Every run records `engineVersion`, so results from 0.3.x stay explainable.

- **Scope:** `flow.ts`, `demand.ts`, `calendar.ts`, `network/*` (shares,
  simulate, curtailment, ewr, stats, topology), `run.ts`, and the importer's
  month-list parsing. Out of scope: `quality.ts`, `compare.ts` and the
  multiple-outlet check. (`flow.ts`, the legacy runoff model, was removed in
  engine 1.0.0 with H1, issue #16; its findings E1, E2 and W4 went with it.)
- **Method:** each finding has a failing test first, then the fix. Decisions
  that need hydrological or policy judgement are marked **Needs hydrologist**,
  with a recommendation, and the engine's behaviour for them is unchanged.
- **Known limitations** (WP-3.13): every item below whose decision is still
  open (*pending*, *Needs hydrologist*, *Warned*, *Built*) is printed on
  every report's validation statement and sign-off. The list is generated
  from the two tables; after changing a decision run `pnpm gen:liability`
  (`packages/engine/src/liability/limitations.test.ts` fails until you do).
- **Policy** (CLAUDE.md rule 10, [STACK.md](./STACK.md)): engine correctness is
  judged by documented hydrology and the invariant tests. The client catchment
  regression suite records where results differ from the workbook, and why
  ([§ Regression suite](#regression-suite-deviation-list)).

## Findings

Severity is the effect on results a user would act on. File:line refers to
engine 0.4.0.

| ID | Severity | Where | Finding | Evidence | Decision |
| --- | --- | --- | --- | --- | --- |
| **E1** | Medium | `flow.ts:207-215` | **Day 1 of every run recedes at an extrapolated factor.** The workbook's reserved row fills in only the base flow and leaves its recession index blank (0). Day 1 therefore recedes at `2·f1 − f2`, far below either factor on a typical curve, so most of the initial base flow vanishes on the first day. When `f2 > 2·f1` the factor is negative, the base flow goes below zero, and it **stays negative for the whole run**, because `rain / negative base` is never above the 1.5 reset ratio. The blank pulse index also made a first-day storm take the base index. | `flow.test.ts` › "day-1 state (audit E1)" (3 tests) | **Fixed.** The day before the run is a steady base-flow state: base = resultant = `BaseFlowInitial`, and every index is that flow's own position on the curve. A master recession curve describes recession as a function of the current flow alone ([Tallaksen 1995]; [Lamb & Beven 1997]), so the steady state is that flow's own index. Removed with the legacy model in engine 1.0.0 (issue #16). |
| **E2** | Low | `flow.ts:91` | A pulse index below 1 (`ShiftPeakIndexLo` = 0.9) extrapolates below the first factor. With a steep table head this can be negative, which would make the flow negative. | `flow.test.ts` › "recede (audit E2)" | **Fixed.** The factor is clamped at 0. A recession can shrink a flow to nothing, never below. This changes nothing where the factor is ≥ 0, which covers a table whose head is not steep. Removed with the legacy model in engine 1.0.0 (issue #16). |
| **R1** | Medium | throughout; decision on engine review **F5** | **Rounding does not belong in the model state.** The workbook rounds almost every column, and it matters in three ways. (a) A receding flow stops once `flow × (1 − f) < 0.5`, so every recession stops at a floor of about `0.5 / (1 − f)` for the curve's tail factor `f`, however long the drought lasts. That is exactly the low-flow regime the EWR is about. (b) Splitting a flow creates or destroys water: with 4 equal farms, a natural flow of 2 m³/day gives 4 m³/day of runoff (`ROUND(0.5)` = 1 each), and 1 m³/day gives 0. (c) Small quantities vanish: a 0.4 m³ dam became "no dam", and rounding a fractional inflow split drove supply negative (found earlier by the fuzz tests). There were also two different `excelRound` implementations (F5). | `run.test.ts` › "no rounding in the balance (audit R1)" (`flow.test.ts` › "no rounding in the model state" went with the legacy model in engine 1.0.0) | **Fixed.** The engine keeps full float64 precision everywhere: rain flow (no `INT`), recession and indices, demand chain, fragments, dam splits, return flow, capacity, initial storage, transfer cap, the observed-flow conversion, and every `[Shortfalls]` column (no `ROUND` / `ROUNDDOWN`; closes Q14 and Q15). Presentation (UI, exports) rounds for display. `network/round.ts` keeps only Excel `ROUNDDOWN`, for a curtailment test that replays workbook cells; its Excel `ROUND` lost its last caller with the legacy model (engine 1.0.0) and was removed. In curtailment, float cancellation noise below 1e-12 relative is reported as 0, so a farm already at its equitable share doesn't show a gain of 1e-16 m³/day. |
| **G1** | Medium (networks with a confluence gauge) | `network/simulate.ts:147` | **A gauge's shortfall was the sum of its branches' shortfalls.** The gauge sheet sets `I = Σ upstream AA`. When one branch is 100 m³/day short and another has 100 spare, the confluence's flow meets its EWR, but the gauge reported −100, and a farm below it read that value into its own incremental shortfall. | `run.test.ts` › "EWR at a confluence gauge (audit G1)" | **Fixed.** A gauge's shortfall is `MIN(ΣU − ΣZ, 0)`, which is the same definition as a farm's AA and as the outlet series. A gauge with one upstream element is unchanged. How farm shortfalls are *attributed* is Q17 (decided, engine 0.17.0). |
| **C1** | Medium (when calibrating to Pitman) | `run.ts:315` | **Pitman flow was scored against the impacted outflow.** Pitman flow is *naturalised*: modelled flow with no farms, dams or abstraction ([WR2012]). Comparing it with the simulated **outflow**, after irrigation and dam storage, scores the rain model against a record of a different quantity. | `run.test.ts` › "scores natural flow … against naturalised Pitman flow (audit C1)" (removed with P1) | **Fixed.** Pitman is compared with `natural_flow`. Gauge and logger records measure the impacted river and are still compared with `simulated_outflow`. `CalibrationStats.simulatedKey` says which series was scored. **Superseded by P1 (engine 0.10.0):** Pitman is no longer a calibration record, so every record is scored against `simulated_outflow`. |
| **H1** | **High** (structural) | `flow.ts:230-231` (reset), recession curve (removed in engine 1.0.0) | **The rain model does not conserve water at the event scale.** When a storm's peak is above 1.5 × the receded base flow, the base flow resets to the peak and then recedes along the *slow* part of the curve. A single 10 mm winter storm on a dry catchment can then return **several times** its rain volume over the following year with typical parameters, more on a larger catchment. Small storms return relatively *more* than large ones (a 100 mm storm returns less than its rain), which is the opposite of how catchments behave: runoff coefficients rise with storm depth and antecedent wetness ([Beven 2012]). Calibrated annual totals can still look plausible (the example catchments' run coefficients are 0.34–0.68), but only because the parameters compensate. | The probe numbers above; until engine 1.0.0 `run.test.ts` › "W1" (the 10 mm storm, coefficient > 1) and "H1: every legacy run carries LEGACY_NOT_EVIDENCE"; now `runoff/event-scale.test.ts` › every model in `RUNOFF_MODELS` passes `checkEventScale`, with no exemption | **Removed in engine 1.0.0 (issue #16, 2026-09-26): GR4J is the only runoff model.** The legacy model (`flow.ts`, `runoff/legacy.ts`), its calibration keys and its fit bounds are gone; migration 064 moved stored projects to GR4J. A stored legacy run stays readable, badged "Workbook comparison", never re-run, and can't be nominated as evidence, signed off or published. The operator waived the planned trigger (the hydrologist seeing the GR4J results with the Phase 9 bands first). History: the recommended durable fix was a bounded event volume (runoff = C(R, wetness) × R × area, C ≤ 1) routed through a unit hydrograph or linear stores, with baseflow fed by a recharge fraction; candidates were IHACRES ([Jakeman & Hornberger 1993]), GR4J ([Perrin et al. 2003]) or the bucket module (model.md §5). A W1 guard (runoff coefficient > 1) shipped first. GR4J became selectable in engine 0.5.0 ([issue #4](https://github.com/jaredhoward-dev/project-water-management/issues/4), model.md §2.4a) and passes the event-scale invariant (`testing/runoff.ts` `checkEventScale`); it became the default in 0.11.0. On 2026-09-24 (persona recommendation) legacy was kept unchanged as a workbook comparison only, every legacy run carrying `LEGACY_NOT_EVIDENCE`; on 2026-09-25 GR4J was decided as the model on record (issue #4 closed, the hydrologist's sign-off assumed by the operator). The last end-to-end comparison of legacy natural flow with the workbook (engine 0.45.0) passed and is recorded in `run.test.ts`. |
| **N1** | Medium | `demand.ts:55-56`, `simulate.ts:166-172` | **Irrigation efficiency and return flow don't add up.** Demand F is crop water use (A-pan × crop factor − effective rain). Supply G meets F, and `returnFlowPct × G` flows back the same day. So a fully "supplied" crop consumes only `(1 − r)·F`: with r = 10 % it is 10 % short of its requirement while the model reports 100 % supplied. In the usual formulation, abstraction = net requirement / application efficiency, and part of the losses returns ([Allen et al. 1998]; [Keller & Bliesner 1990]). | Worked example: F = 100, r = 0.1 → G = 100, T = 10, crop use = 90. `run.test.ts` › "irrigation efficiency and loss return (audit N1)" (F = 100, e = 0.9 → G ≈ 111.1, crop use 100; β share of losses; deficit and fraction against D; e = 1, β = 0 bit for bit; a legacy model runs as migrated) | **Decided (persona recommendation, 2026-09-24; decided by the client's hydrologist 2026-10-03, issue #90) — engine 0.16.0, the return flow as a share of supply 1.71.0, irrigation systems per crop and unit 1.72.0.** Per farm `irrigationEfficiency` e (0 < e ≤ 1) and `lossReturnFraction` β (0–1). Per day: `D = F / e`; `G = MIN(available, D)`; crop use `e·G`; return `T = β(1 − e)·G` to the river the same day (replacing `returnFlowPct × G`); consumptive use `G − T`; supplied fraction `G / D`; deficit `W = D − G`; curtailment works in D and G. F and D are both run series (`crop_requirement`, `demand`). The balance V = (H + I + J) − (G − T) − ΔQ − U keeps its form. Migration 006 backfilled from r = `return_flow_pct` (r = 0 → e = 1, β = 0, bit-identical; r > 0 → e = 1 − r, β = 1: the crop is now fully supplied and abstraction rises by 1/(1 − r); r = 1 → e = 0.01) and **dropped `return_flow_pct`** (never deployed); `upgradeLegacyModel` maps older documents and run snapshots the same way. New farms default to e = 0.90 (drip, confirmed by the client 2026-09-28, issue #90; e = 0.80 before), β = 0.5 until engine 1.71.0; the one-node form's system helper and the Load crop factors dialog share one table, `IRRIGATION_SYSTEMS` (SABI 2021 Table 4: drip 0.90, micro 0.82, pivot 0.85, permanent sprinkler 0.80, movable sprinkler 0.75, surface 0.70). Only a new farm takes the default; the run never reads it, so no engine version change. The "upstream farm helps a starved neighbour via return flow" effect is real under N1 (bounded by G ≤ D); attribution by net consumptive use handles it (Q17, separate task). Engine 0.43.0 (issue #54): a crop may carry its own e, overriding the farm's for that crop; the farm runs on its crops' efficiencies combined by the requirement-weighted harmonic mean, which keeps D = Σ F_c / e_c and the losses exact, one e per farm ([model.md §2.3](./model.md#23-irrigation-demand) step 6). **Engine 1.71.0 (the client's hydrologist, 2026-10-03): the return flow is a share r of the water supplied, not of the losses.** The irrigation losses that infiltrate and return are entered as `returnFlowFraction` r, the share of the irrigation water supplied returning to the river the same day: `T = r·G`, with 0 ≤ r ≤ 1 − e (only the losses can return; a run caps r at 1 − e of the unit's combined efficiency, with a warning, and the unit form flags a value above it; engine 1.72.0 dropped 197's refusal, since a crop's system or the systems' table, set elsewhere, moves the losses). New farms default to r = 0.10, all of drip's losses at e = 0.90. Migration 197 backfilled r = β(1 − e) and dropped `loss_return_fraction`; `upgradeLegacyModel` converts run snapshots and documents the same way, and a stored scenario op setting β (`LEGACY_LOSS_RETURN_FIELD`) applies as r = β(1 − e) of the node it meets. Results are unchanged for a saved model except on a unit whose crops carried their own efficiency: β followed the crops' combined losses, r is a fixed share of the supply (`run.demandOptions.test.ts`); a re-run, `verifyRun` and the farm audit of a stored ≤ 1.70.0 run convert β at the unit's planting blend under the run's A-pan (`upgradeLegacyInput`), so they agree with what it ran. **Engine 1.72.0 (the client's hydrologist, 2026-10-03):** each crop is on an irrigation system from a per-project table (the SABI rows, editable, plus the project's own), by default or per unit; e is the system's, and a unit's own e is only the fallback for a planting with no system (migration 198 gives every planting one). A stored op setting a unit's e puts its plantings on the row with that efficiency, as it meant. |
| **N2** | High (dam-dominated farms) | `simulate.ts:165-169` | **Dam evaporation and seepage are ignored.** A farm dam loses open-water evaporation, about 0.7–0.8 × Class-A pan ([Linsley et al. 1982]; WR90 gives monthly lake factors), which is 5–8 mm/day in a hot, dry summer. A 100 000 m³ dam with about 3 ha of surface loses roughly 150–240 m³/day, several % of its capacity per month, exactly when irrigation draws on it. The model overstates summer storage and supply. | Order-of-magnitude example above. `run.test.ts` › "dam evaporation and seepage (audit N2)" (100 000 m³, 3 ha, 6 mm/day = 180 m³/day; area follows storage; rain on the dam before the threshold; seepage joins the outflow; never below empty; the capacity ÷ 3 m estimate and W6; no dam unaffected); `run.invariants.test.ts` › "catches dam evaporation, rain on the dam or seepage that does not follow the dam"; on the client catchment "N2: with the estimated dam areas every self-check passes" | **Decided (persona recommendation, 2026-09-24; provisionally decided 2026-10-01 from the published practice, pending the client's hydrologist, issue #90) — engine 0.16.0.** Per dam per day, before irrigation (after the day's transfers): surface `A = A_full·(Q[t−1]/cap)^b`, `b` = `damAreaExponent` (default 0.7, [Liebe et al. 2005]); evaporation `E = k_lake·Apan[month]/daysInMonth/1000·A` with `settings.lakeEvapFactor` k_lake (default **0.75**, an A-pan factor; the WR90/WR2012 lake factors are S-pan based and must not be applied to A-pan directly; engine 1.49.0 offers them converted to A-pan as Settings presets, model.md §2.7a item 4, without changing the default, and which one the client's catchment takes is the hydrologist's, [followups.md § Hydrologist](./followups.md#hydrologist)); rain on the dam `Pd = rain·A/1000` (the day's rain before any threshold); seepage `Sp = damSeepagePerDay·Q[t−1]` (default 0), which joins the farm's outflow U the same day. Clamped so storage stays ≥ 0 (E ≤ Q[t−1] + Pd + J, Sp ≤ what is left). New node fields `dam_area_full_m2` (nullable), `dam_area_exponent` (0.7), `dam_seepage_per_day` (0) in migration 006. An unknown area is estimated as 7.2 · C^0.77 m² from engine 1.63.0 ([Maaren & Moolman 1985] via [Sawunyama 2013], a South African farm-dam relation; capacity ÷ 3 m before, after a "Mantel & Hughes 2023" that could never be found) and the run warns (**W6**) naming how many dams used it. The area exponent stays 0.7 (WR2012's 0.6 is an all-reservoir average) and a save takes 0 < b ≤ 1 from engine 1.63.0 (no basin has b > 1). New series `dam_area`, `rain_on_dam`, `dam_evaporation`, `dam_seepage`; the balance V = (H + I + J + Pd) − (G − T) − E − ΔQ − U and the water balance (rain on dams in, dam evaporation out) include them, and `checkWorkings` recomputes all four from the settings and `rain_final`. A farm with no dam (cap 0) is unaffected. The land runoff model's area includes the dam surfaces, so rain on a dam is partly counted twice (small for farm dams; flagged for the hydrologist). **Engine 0.21.1, the b > 1 limiter:** for b > 1 evaporation is also capped at (1 − seepage) × Q[t−1] / b. Without it the daily step, which applies the start-of-day surface to the whole day, turned order round on very shallow dams (a day's evaporation above 1/b of the dam): a fuller dam ended the day with less water than a lower one, and doubling demand raised a farm's supply fraction (fuzz seeds 4197, 7686, 15979, 17277; up to 0.838 → 0.870). The cap is the largest loss that keeps the order, a limiter rather than physics: on an extremely shallow dam it understates the exact (shrinking-surface) evaporation, where the uncapped step overstated it. It never binds for b ≤ 1, so default dams, the replay (area 0) and the client catchment's estimated-area test are unchanged. Tests: `run.test.ts` › "engine 0.21.1: with b > 1 a fuller dam never ends the day with less water", `run.invariants.test.ts` › "engine 0.21.1: doubling crop areas …". Reviewed by the simulated hydrologist persona (2026-09-25), who also recommends narrowing the allowed range to b ≤ 1 ([followups.md](./followups.md)). |
| **N3** | Medium | `demand.ts:55-56` | **Effective rain is applied day by day with no carry-over.** The daily demand is a monthly average, and rain offsets only the day it falls on: a 60 mm day cancels one day of demand and the rest is lost. There is no soil-water store, so demand in the days after heavy rain is overstated, while light rain (≤ threshold) never counts (Q6). | Code read; `demand.test.ts` › "farmDailyDemand … (N3)"; `run.test.ts` › "soil-water store (N3, engine 0.14.0)" and, on the client catchment, "N3: the soil-water store only lowers demand …"; `verify.test.ts` › "catches a soil-water store that overflows …" | **Decided (persona recommendation, 2026-09-24; provisionally decided 2026-10-01 from the published practice, pending the client's hydrologist, issue #90), engine 0.14.0.** A simulated hydrologist recommended a root-zone soil-water balance ([Allen et al. 1998], FAO-56 ch. 8) over monthly effective rainfall ([Dastane 1974]), and the engine now carries effective rain over through one store per farm, a one-bucket form of it: Pe is added to the store, the day's gross demand is met from store + Pe first (so a big rain still covers its own day, as before), and what is left is kept up to `settings.effectiveRainStoreMm`; the excess drains or runs off, water the runoff model already counts. Default **25 mm** = 0.5 × 100 mm/m × 0.5 m, the readily available water of 0.5 m of roots in a 100 mm/m soil (FAO-56 Tables 19 and 22). **0 mm reproduces the workbook bit for bit** (tested). Demand stays precomputed, independent of supply, so `network/simulate.ts` only carries the new working column. The farm's `effective_rain` column is now the rain *used* that day and `soil_water` the store at the end of the day (mm); a new self-check, `soilWater`, holds the store within 0 … size and Σ used ≤ Σ Pe (model.md §2.3 step 4, §6). The crop factors are confirmed to multiply **A-pan** (`grossCropMm`), not ET₀ (about 0.7–0.85 × pan, [Green 1985]); the Crops tab now says "× A-pan, not FAO Kc" and flags a factor above 1.0 as a hint. **For the hydrologist:** confirm the approach and the size (per soil and root depth), or set 0. |
| **N5** | Medium (where boreholes pump near the river) | `network/simulate.ts` (no groundwater) | **Groundwater was not modelled.** Farms that supplement from boreholes showed their full deficit, and pumping near the river, which lowers the dry-season base flow the EWR depends on, was invisible. Nothing about it appeared in the balance. | `network/boreholes.test.ts` (supplemental vs primary, the drought trigger, same-day depletion, the lag conserving volume, the clamp and its warning, less deficit, a user's boreholes); `verify/checks.ts` › `checkGroundwater`; the fuzz generator gives 30 % of networks boreholes | **Built (engine 0.23.0, roadmap WP-1.34, migration 012), off by default; the method provisionally decided 2026-10-01 from the published practice, pending the client's hydrologist (issue #90); its values need client data.** Per farm or other user: a borehole capacity (m³/day), a rule (supplemental / primary / drought with a dam trigger), a stream-depletion share d and a lag k. Groundwater counts as supply (part of G, its losses return like any other); d × pumping is taken from the node's outflow through a linear reservoir (α = 1 − e^(−1/k)), clamped at the flow there, the unmet part reported and warned about. The method, and why not Glover/Hunt or the GR4J routing store: [model.md §2.7d](./model.md). Engine 0.36.0 (WP-3.9, migration 043) adds individual boreholes with annual caps per water year, an emergency mode and a dam target, and annual use per farm against the caps and the GN 538 ceiling (`network/boreholes.test.ts` › individual boreholes). |
| **N4** | Low | `simulate.ts:114` | **Transfers ignore the receiving dam's free space, and the source's irrigation comes second** (Q3). Water pumped into a full dam spills straight away, and the transfer is decided before the source irrigates. | Code read. `run.test.ts` › "caps a transfer at the destination's room", "still serves the demand of a destination without a dam", "shares a destination's room pro rata", "shares a dam pro rata … whatever the list order (Q18)", "lower priority first"; `run.invariants.test.ts` › "Q18: transfer rules sharing a dam give the same results in any list order" | **Decided (persona recommendation, 2026-09-24; provisionally decided 2026-10-01 from the published practice, pending the client's hydrologist, issue #90) — engine 0.16.0.** Each rule moves `v = MAX(0, MIN(srcFree, dstRoom, maxDaily))`: `srcFree = Q_src[t−1] − drawn today − reserve` (reserve = cap × MAX(rule min, the dam's minimum operating level), Q5) and `dstRoom = cap_dst − Q_dst[t−1] + D_dst[t] − already scheduled into dst today`, so a transfer to a farm with no dam still serves its demand. New `transfer.priority` (integer, lower first; migration 006 set it to each rule's old position, id order). Within a priority, rules into one destination share its room and rules from one source share its free water, each pro rata to its own limit MIN(maxDaily, srcFree), so results never depend on list order; the order-invariance check no longer exempts shared sources. "Source irrigates first?" stays as before: transfers are settled from yesterday's storage before any farm irrigates (documented, no per-rule option). **Engine 0.19.0:** `dstRoom` counts the destination dam's own rain, evaporation and seepage that day (N2): `cap_dst − (Q_dst[t−1] + Pd − E − Sp) + D_dst[t] − scheduled`. Until then a dam that loses water was topped up short by its losses and could drop under its dead storage and supply nothing while the source had water to send; the shortfall didn't scale with demand, so doubling crop areas raised the farm's supply fraction (2 000-case soak, seed 921). `checkTransferLimits` reads the room the same way, so the old under-transfer is now a failed self-check. Tests: `run.test.ts` › "counts the destination dam's own losses today in its room", `run.invariants.test.ts` › "seed 921: …". **Engine 1.29.0 (issue #67):** `dstRoom` adds a *fixed* release's floor (the release with no inflow and nothing transferred in, model.md §2.6), so a full dam with a fixed release takes back what it releases instead of sitting one release below full, and that water passes on below it the same day; a pass-inflow release isn't counted (it is at most the inflow, which the room doesn't count). Tests: `network/dam.test.ts` › "a transfer into a full dam with a fixed release …". **Engine 1.31.0 (issue #200; for the hydrologist's N4 review with the rest):** `dstRoom` adds the most the dam can be drawn instead of `D_dst[t]`: D less its primary direct boreholes' room (within the groundwater allocation room), capped at the surface allocation room (model.md §2.6), so a transfer no longer brings water a primary borehole already supplied or a cap stops the farm using, which spilled the same day. The water-year reset of those volumes moved before the transfers. `checkTransferLimits` reads the room the same way, replaying the primary units. Still counted in full: off-take water used first and a river-first pump, known only after the transfers are settled; where they meet part of D, that part can still spill (a known limitation, model.md §2.6). Tests: `network/dam.test.ts` › "transfer room (audit N4, issue #200)". |
| **N6** | Medium (a dam with two or more transfer rules of one priority at different reserves, counting a rule active that month at rate 0); none on the client catchment (one rule) or the examples (bit-identical) | `network/simulate.ts` step 3 of the transfers (engine 0.16.0 – 1.35.x; found reviewing issue #73, PR #237) | **A transfer rule that moves nothing relaxed its siblings' reserve.** Rules of one priority from one dam shared a single pool of free water, the *largest* of their `srcFree` values: the lowest reserve among the rules active that month. A rule active at rate 0 (a listed month at rate 0), or any sibling keeping less, lowered the floor for all of them, so two 50 %-reserve rules from a full 1 000 m³ dam moved 800 m³ with a 0 %-reserve rate-0 rule beside them (the dam ended at 200 m³, below both reserves) and 500 m³ without it. Each rule's own `srcFree` capped only its own volume, never the rules' total. | `run.test.ts` › "rules of one priority from one dam keep each rule's own reserve (engine 1.36.0)" (the 800 vs 500 case in both list orders, different reserves at one priority, three reserves, and the self-check catching the old result); `run.invariants.test.ts` › "engine 1.36.0: several rules from one dam …" (120 random networks with 3–5 rules on one dam at mixed reserves, rates incl. 0, priorities 0/1; `checkAll`, order invariance included). Against the 1.35.0 engine that property test fails (seed 41: the rules of a 50 % reserve sent 14.47 m³ of 10.34 m³ above it); the ordinary random soak (1 000 seeds) did not, since three rules on one dam at one priority are rare there. | **Fixed, engine 1.36.0 (ER-11); how a band is shared decided pending the hydrologist (with N4).** Each rule draws only above its own reserve: a source's water is split into bands at its rules' reserves, and each band is shared, pro rata to what each still wants, by the rules whose reserve is at or below it (model.md §2.6). A rule with no rate this month is not active. Keeping each rule above its own reserve is a bug fix; *how* a band is shared (pro rata to what each rule still wants, rather than, say, the lower-reserve rules drawing their exclusive lower water first) is an operating-rule choice, decided pending the hydrologist's review of transfers with N4. Where a source's rules all keep one reserve it is the old formula to the bit (the three examples and the client catchment are unchanged to the bit). New per-rule invariant in `checkTransferLimits` (every saved run): the rules of one priority keeping at least a rule's reserve take together at most `MAX(0, storage[t−1] − taken by lower priorities − that reserve)`. The earlier per-farm check (sent ≤ storage − the *lowest* reserve) could not see it. |
| **M1** | Low | `scripts/wbt-import/{calibration,extract_project}.py` | **Month lists were imported with the workbook's substring bug.** `FIND(m & ",", list & ",")` makes "11" also mean January and "12" February, and the importer copied that into the project. | `scripts/wbt-import/test_months.py` | **Fixed.** The importer keeps the months a list names and prints a `note:` when the workbook would have added others. Neither sample workbook's lists are affected. Since engine 1.0.0 only transfer months are read: the summer months belonged to the legacy runoff model, so their note went with it (issue #16). |
| **W1–W5** | Low | `run.ts`, `flow.ts`, `network/shares.ts` (retired in engine 1.105.0) | Inputs that are physically impossible or silently patched gave no warning. | `run.test.ts` › "soundness warnings (audit W1–W5)" | **Fixed (warnings, no numeric change):** W1 runoff coefficient > 1 (H1; since engine 1.0.0 it names GR4J's stores, or for natural flow a caller supplies says "more runoff than rainfall"); W2 days with no rainfall value, treated as dry; W3 a farm area ≠ hi + lo by more than 1 % (review F7; one warning per run from `quality.ts` `areaMismatches`, also in `RunSummary.dataQuality.areaMismatches`; **closed for new runs** in engine 1.105.0, issue #616: the high- and low-MAP areas are retired with the Hi/Lo method (FM1), so nothing can drift and a run makes no `areaMismatches`; an older run's still reads); W4 recession factors outside 0–1, a rising curve, or tables of different length (gone with the legacy model in engine 1.0.0); W5 days of natural flow taken from the Pitman fallback (Q7; removed with the fallback in engine 0.10.0, P1). |
| **B1** | High (catchments with gaps in the catchment rain) | `prepare.ts` `prepareRun`, `rain.ts` (engine 0.7.0) | **CHIRPS fills gaps in the catchment rain without bias correction.** Rain used (column R) falls back to raw CHIRPS on every day the catchment rain is blank. At catchment scale CHIRPS can read a fraction of the catchment's gauges, by different amounts in different seasons, so a fallback year can run far too dry. GR4J, which conserves water, then makes too little flow in those years; the hydrologist's review of issue #4 phase 6 made this condition 1 for adopting GR4J. | `rain.test.ts` (known factors, minimum-sample fallback, low-vs-CHIRPS years excluded, flagged runs left out day by day, kept-dry days kept, the keep-dry guard, catchment and forecast rain untouched, no CHIRPS → no-op, skewed TZ, GR4J balance still closes); `run.test.ts` › "B1: changes CHIRPS only on the fallback days" (client catchment) | **Fixed.** CHIRPS used as fallback is scaled by a per-calendar-month factor Σ catchment / Σ CHIRPS over the days both have a reading, leaving out suspect catchment rain: low-vs-CHIRPS water years whole, and (engine ≥ 0.18.0) the days of flagged zero runs not kept dry and of listed missing periods one by one. Kept-dry days stay in unless bias-corrected CHIRPS over them exceeds max(50 mm, 25 % of usual annual rain), which leaves their year out and warns (up to 0.17 every year a flagged run touched was left out). A month with fewer than 90 shared days or 50 mm of CHIRPS takes the pooled factor; with no pooled factor CHIRPS stays raw and the run warns. Factors are clamped to 0.25–4. Catchment and forecast rain are unchanged. Linear scaling per month ([Teutschbein & Seibert 2012]). Rules and reasons: [model.md §2.4b](./model.md#24b-chirps-fallback-bias-correction). It changes both runoff models and irrigation demand, so the regression suite names B1 (below). A setting, `chirpsBiasCorrection: 'monthly' \| 'none'` (default `'monthly'`), turns it off for a CHIRPS series that is already corrected; this is not a workbook-compatibility mode (model.md §2.4b, "Why a setting"). From engine 1.53.0 an opt-in `chirpsQuantileMap` (CR-23, off by default, so the fix above is unchanged without it) also matches the gap fill's wet-day frequency and intensity to the catchment's, month by month, keeping each month's corrected total, with the monthly factor alone as the fallback where a month and its season have fewer than 30 wet days (model.md §2.4b *Quantile map*; `rain.quantileMap.test.ts`). From engine 1.101.0 an opt-in `gapRain` fills the gaps from ERA5-Land, or CHIRPS then ERA5-Land, and the recent days from IMERG Late, each corrected on its own fit by the same rules (GR1–GR6 below; `gapRain.test.ts`). |
| **B2** | High (catchments whose rain record has gaps exported as zeros) | `rain.ts` `zeroRainMask`, `prepare.ts` `prepareRun` (engine 0.15.0) | **Missing catchment rain recorded as 0 runs the catchment dry.** A zero is a reading, so it blocks the CHIRPS fallback that a blank day gets (§2.10a). The issue #2 check found these stretches but only warned. | `rain.test.ts` › "zero-rain runs treated as missing (CR-20, B2)", "a flagged zero run is filled only where CHIRPS reads more than the threshold …" (the exactly-2 mm edge, a blank CHIRPS day, the factors unmoved); `run.test.ts` › "B2: sets aside exactly the flagged zero runs' days CHIRPS reads more than 2 mm on …" on the client catchment | **Fixed, engine 0.15.0 (CR-20, issue #2; operator decision 2026-09-24; provisional decision 2026-10-01 keeps the default; which runs are real is pending the client's station records). Revised, engine 1.81.0 (issue #507 item 3, decided by the client's hydrologist 2026-10-10, below):** a flagged run's day is set aside only where the stored CHIRPS reads more than `settings.zeroRainRuns.fillAboveChirpsMm` (2 mm by default) or nothing; at or below it the gauge's zero stays a dry day, since CHIRPS reports too many light-rain days (D7). Before rain used is picked, a run blanks the catchment rain on those days of every flagged zero run, so bias-corrected CHIRPS then forecast rain fill it. `settings.zeroRainRuns` sets the mode (`'missing'` by default, or `'asRecorded'`, the workbook's rule), keep-dry periods (flagged runs confirmed as real) and extra missing periods. The stored series never changes; the run reports every period and the rain that replaced it, and marks each day (model.md §2.4c). The regression suite replays with `'asRecorded'`. |
| **B3** | Medium (catchments whose rain network changed over the record) | `doublemass.ts`, `prepare.ts` `prepareRun` (engine 0.18.0) | **The CHIRPS factors blend eras that disagree.** One factor per calendar month is fitted over the whole record. If the catchment / CHIRPS ratio changed part-way (a station opened, closed or moved; a new way of building the catchment average; a CHIRPS change), a gap in the latest era is filled with an older era's ratio, possibly several times too wet or too dry. Nothing checked for it (CR-20's open part). | `doublemass.test.ts` (no break, one break, two breaks, a change under 20 %, the 5-year minimum segment, too-short record and short years, suspect days left out, skewed TZ, the run warning, through `runModel`); `run-tables.test.ts` › "double-mass block" | **Warned, engine 0.18.0 (CR-20).** A double-mass check on water-year totals finds up to two breaks (BIC on the annual ratios, exhaustive search, 5-year segments) and reports one at a slope change of 20 %+ confirmed by Pettitt p < 0.05 or a BIC gain ≥ 6: a `doublemass` data check, `dataQuality.doubleMass`, a Data-tab chart and a summary-CSV block, and a run warning when CHIRPS fills days in a segment whose slope differs 20 %+ from the fit's pooled ratio (model.md §2.10a). It does not change the fit: a break doesn't say which record is wrong. **Durable fix, engine 0.29.0 (issue #40 (a)):** `settings.chirpsFitPeriod` fits the factors per listed water-year range (each with a reason; the double-mass breaks only propose ranges), falling back per range to its pooled factor, then all the ranges'; `missing` and filled days stay out of every fit; the run warning names the range whose factors filled each gap (model.md §2.4b *Fit period*; `rain.fitperiod.test.ts`). The default stays `'all'`, so no result column moves and the regression suite is unchanged. **Gauge-anchored alternative, engine 0.30.0 (issue #40 (b)):** where the network change broke the catchment series itself, `settings.rainSource` replaces a period with a second gauge (`rain_catchment_alt_mm`) × monthly factors, fixed with provenance or fitted against a gauge-free reference; the replaced days stay out of every fit (model.md §2.4e; `rainSourcePeriods.test.ts`). Off by default. |
| **B4** | Medium (catchments whose gauge was not read every day) | `accumulation.ts`, `rain.ts` `zeroRainMask` / `chirpsBiasFactors`, `prepare.ts` `prepareRun` (engine 0.20.0) | **Untagged multi-day accumulations put several days' rain on one day, and the zero-run fill counted it twice.** An observer who skips the gauge enters 0 (or nothing) for the unread days and the whole total on the reading day ([Viney & Bates 2004]): the total is right, the days are wrong. The model then sees a dry spell and one huge storm, which a runoff model turns into far more quick flow than the same rain over several days. Worse, when the run ends in a flagged zero run (§2.4c), engine 0.15–0.19 filled the run from CHIRPS *and* kept the reading, so that rain was counted twice. | `accumulation.test.ts` (detector cases and negatives: small reading, short run, CHIRPS wet on the day or a day late, rain only the day before, a storm after a dry spell, missing CHIRPS, the factor; engine 1.84.0: trusted zeros before a large reading are no run, mixed zeros and blanks count only the blanks after the last 0, a flagged zero run counts as blank; spreading keeps totals; keep-reading, as-recorded, listed windows, missing and keep-dry precedence; the double-count regression and a long flagged zero run's reading set aside through `runModel`); `accumulation.outage.test.ts` and `e2e/rain.outage.e2e.test.ts` (engine 1.70.0: 7 vs 8 blank days, blanks and zeros mixed, outages before a run and at the record's start, the set-aside reading, its overrides and the fit, a backward-scan reference and seeded property tests); `run.test.ts` › "B4: spreads each detected accumulation …" on the client catchment | **Fixed, engine 0.20.0 (issue #2).** A reading of ≥ 20 mm after ≥ 3 days of 0 or blank, on a day bias-corrected CHIRPS (±1 day) reads < 25 % of it, with CHIRPS over the run (the day before left out) ≥ 50 % of it, is an accumulation over the run (its last 92 days at most) and the reading day. By default (`settings.zeroRainRuns.accumulationMode: 'spread'`) its recorded total is spread over those days in proportion to bias-corrected CHIRPS; the zero-run fill leaves them alone, and the CHIRPS factor fit leaves them out day by day. `keepReadings` keeps a confirmed one-day reading, `addAccumulations` lists a window by hand. The stored series never changes; the run reports every window, and marks each day (model.md §2.4d). The regression suite replays with `'asRecorded'`. **Engine 1.70.0 (issue #90 Q31, issue #393):** a blank stretch counts only up to 7 days; a longer one (or a stretch of days listed as missing, which count as blank) is an outage that ends the run, and a ≥ 20 mm reading straight after it that passes the CHIRPS tests over it is set aside as missing (CHIRPS fills its day, out of the fit, warned) instead of spread over the outage's last 92 days, which had put one reading's total in place of a season's CHIRPS fill. Provisional, to be confirmed by the hydrologist. **Engine 1.84.0 (issue #90 *Multi-day rain accumulations*, issue #523 A2):** only blank days make a run. A recorded 0 is a reading: it ends the run and is never part of a window, so 0 mm days followed by ≥ 20 mm is real rain and stays on its day (up to 1.83.0 days of 0 counted like blanks, and a window could cover up to 92 days of zeros). A window is now 3 to 7 blank days plus the reading day; the 92-day cap bounds only an outage reading's CHIRPS test. The spread, the thresholds, the CHIRPS tests and the outage rule are unchanged. **Provisional, pending the hydrologist (issue #523, the operator's rule "spread only if the preceding days are marked missing"):** zeros §2.4c flags as a suspect zero run and sets aside as missing count as missing (blank) days for the detection (`flaggedZeroSpans`), its CHIRPS-dry days included: 3 to 7 of them before a ≥ 20 mm reading make a spread window, and more trigger the outage rule (the reading set aside, CHIRPS fills its day, warned). Zeros §2.4c trusts (not flagged, keep-dry, or zero-run mode `'asRecorded'`) still end the run, so the reading stays on its day. Without it, the first 1.84.0 build let a flagged run end the run, so its CHIRPS fill and the whole reading both counted, with no warning: the double count this finding is about. The regression suite replays with `'asRecorded'`, so no compared column moves; its "B4:" test checks every detected window's run days are blank or a flagged run's, pins the client outcome in counts and checks no ≥ 20 mm reading after a flagged run is kept whole (`accumulation.test.ts`, `accumulation.outage.test.ts`, `e2e/rain.gaps.e2e.test.ts`, `e2e/rain.outage.e2e.test.ts`: trusted zeros then 20 mm stays on its day, blanks then 20 mm is spread, only the blanks after the last trusted 0 count, 3 to 7 flagged zeros then 20 mm is spread once, a long flagged run then 20 mm is set aside with no double count, 2 blanks is no run, more than 7 is set aside; verify/ probe `flagged-zero-run-outage`, mutants "days of 0 count towards an accumulation's run" and "a flagged zero run set aside as missing ends an accumulation's run"). |
| **B5** | Medium (projects that switch on ERA5-Land or IMERG gap filling) | `gapRain.ts`, `prepare.ts` `prepareRun` (engine 1.101.0, issue #604 R4-B) | **Gap filling from ERA5-Land and IMERG Late runs on method calls the hydrologist hasn't confirmed.** Which product fills which blank day, how each is bias-corrected (its own monthly fit, and for ERA5-Land a wet-day threshold and quantile map), how IMERG Late tops up the newest days, and where the choice applies are calls made in the build, not a reviewed method; a run that uses them carries those choices into its rain, its runoff and its demand. From engine 1.121.0 (issue #834) the uncertainty bands run ERA5-Land members too (model.md §2.10e): each runs on ERA5-Land alone on every day, corrected by its own fit, wet-day threshold and quantile map (GR1, GR2), so a run that fills from ERA5-Land carries the same provisional calls into its bands; IMERG Late's 30-day copy is too short for a member, so the bands leave out its uncertainty. | `gapRain.test.ts`; the provisional calls are GR1–GR6 in [§ Provisional decisions 2026-10-27: the gap-filling product](#provisional-decisions-2026-10-27-the-gap-filling-product-issue-604-r4-b) | **Built, off by default (`gapRain` unset fills from CHIRPS alone, as B1); provisional, pending the hydrologist** (issue #618 0b). GR1–GR6 record each call and its source. Listed here so a validation statement or sign-off on a run that uses ERA5-Land or IMERG says so. |
| **P1** | Medium (projects with a Pitman series) | `flow.ts`, `run.ts`, `calibrate/calibrate.ts`, `project.ts` (engine 0.10.0) | **Pitman flow mixed a second model into the run.** [Flow data] AB fell back to the Pitman column whenever the rain model gave 0 (Q7), so one natural-flow series could hold two models' output; a Pitman series also set the run period on its own, and could be chosen as the calibration record (then scored against natural flow, C1). The Pitman column is monthly modelled flow repeated daily, not a measurement: it can't calibrate a daily model, and as a fallback it hides the days the rain model gives nothing. | `flow.test.ts` › "no Pitman fallback (… audit P1)"; `run.test.ts` › "P1: natural flow never falls back …", "needs a rainfall series …", "calibrates against the configured flow record" (a stored Pitman choice falls back with a warning); `settings.test.ts` | **Removed (operator decision, 2026-09-24).** `flow_pitman_m3s` is no longer a series kind or a calibration record; natural flow comes only from the runoff model, and only rainfall sets the run period. The importer skips [Flow data] column F (with a note), and a workbook whose `rUseFlow` picks Pitman gets a `WARNING` and no `calibrationFlowKind`. A stored Pitman series or choice from an older engine is ignored with a warning, never an error. A workbook whose Pitman column is empty gives the same results as before. A naturalised-flow reference, if one is wanted later, belongs with the WR2012 check (model.md §2.10c) as a comparison, not as an input. |
| **F1** | Medium (projects with a forecast series past the record) | `forecast.ts` (new; roadmap WP-2.12) | **Forecast rain reached every summary.** `runModel` falls back to forecast rain after the record and extends the run to the forecast's last day, and the reporting window with it, so a 14-day forecast entered the farm averages, curtailment, EWR days not met and the compliance grid: yesterday's forecast changed the figures farmers and regulators rely on. Engine 0.28.0 only warned. | `forecast.test.ts` (no forecast; overlap with the record; forecast rain filling a gap; dry days before the tail; no observed rain; simulation end before the forecast); `forecast.invariants.test.ts` and `backend/scripts/examples/catchments.test.ts` › prefix stability; `backend/src/runs/forecast.db.test.ts` | **Fixed without changing `runModel`.** Forecast mode (model.md §2.4f): `forecastFrom` is the first forecast-sourced day after the last observed rain; an ordinary saved run uses `withoutForecastTail` (the forecast cut there, and `simulationEnd` the day before), and a forecast run (`runForecastChecked`) takes every summary and every historical series from that run and only the tail days from the run with the forecast, with `summary.forecast` over them. `runModel`'s own output is unchanged, so the regression and invariant suites are untouched; the new output fields (`forecastFrom`, `summary.forecast`) appear only on forecast runs. `ENGINE_VERSION` 0.35.0 → **0.37.0** for those fields. Since engine 1.28.0 (K1) the run with the forecast is causal, so a forecast run takes every series from it (its historical days equal the ordinary run's to the bit) and only the summaries from the run without the tail. |
| **K1** | Low (short records; float noise on long ones) | `network/landcover.ts` (Q75), `reserve/assurance.ts` (rule tables on the record's flow-duration curve), `runoff/simulate.ts` (warm-up cycling a record shorter than the warm-up), `allocations/mode.ts` (a full allocation's yearly factor) | **The model is not causal.** A few figures are record-wide statistics, so adding days at the end of the record moves values at its start. A 14-day tail on 900-day random networks moved historical series by about 1e-8 relative in most of 240 cases; on records shorter than GR4J's 365-day warm-up, by more, since the warm-up then cycles the new days in. The roadmap's prefix-stability argument ("the simulation is causal") doesn't hold as stated. The Reserve's base flow (`settings.lowFlowMeasure: 'baseflow'`, engine 1.3.0–1.5.x: a three-pass filter over the whole run) was another such figure, of the monthly report rather than a series; engine ≥ 1.6.0 filters each month on a window ending on its last day, so it is causal and exact across a resume ([model.md §2.9d](./model.md)). | The causality probe behind forecast.ts's head comment (a run with a tail vs without, series compared bit for bit) | **Fixed, engine 1.28.0 (issue #67).** Every record-wide figure reads only the run's historical days, those before its forecast tail (`forecastTail.ts`; every day without a tail, so an ordinary run is unchanged): GR4J's warm-up cycles them, the land-cover Q75 is over them, a rule table's natural curves rank the complete months within them and a month the history ends inside isn't assessed (one wholly in the tail is, on the history's curves: the outlook's older path runs its analogue season that way), and a full allocation fits the year the tail starts in on its historical days. A run with a forecast tail therefore has the same series as the run without it on every shared day, to the bit (`checkForecastPrefix` compares an ordinary run of the input with the tail too, and `forecast.test.ts` › "the model is causal across a forecast tail"), and forecast mode takes every series from the run with the tail, with no splice. It still runs the history twice, for the summaries, which cover their whole run (model.md §2.4f). Adding *observed* days still refits these figures, as it should: they are statistics of the record; a snapshot pins them when that matters (model.md §2.16). |
| **S1** | Medium (dams with a sediment rate over a long record; units coming in part-way through one) | `network/development.ts`, `network/simulate.ts` (engine 1.30.0, issue #67) | **A dam's capacity and a unit's abstraction now change over a run, on judgement calls the hydrologist hasn't made.** The sediment rate runs linearly both ways from the survey date (the operator's choice), so a recent survey on a long record starts the dam larger than surveyed, up to 1 + 0.2 × years at the maximum rate, at the same full-supply area. Dead storage, the survey curve's volumes and the dam-level triggers scale with the capacity; a day with no capacity (before the in-service date, or once filled) routes everything on as spill; a full allocation asks for the volume over the days a unit abstracts on. | `network/development.test.ts`, the random networks (`testing/fuzz.ts` `addDevelopment`) | **Built; provisionally decided 2026-10-01 from the published practice, pending the client's hydrologist (issue #90): linear, run back to the in-service date (engine 1.63.0 asks for it), dead storage and the triggers scaled, the full-supply area kept.** Model.md §2.7g. A run warns when a dam is run back to more than 1.25 × its surveyed capacity (`DAM_SEDIMENT_WARN_FACTOR`). Questions: is linear sedimentation right for SA farm dams (or exponential, trap efficiency, Rooseboom's sediment yield map)? how far back should the rate run before the capacity is held? should dead storage fill first, and the full-supply area shrink? A literature source for the rate range is still to add (`docs/calibration-research.md`). |
| **D1** | High (projects whose rain record is shorter than a flow record it was imported beside) | `prepare.ts` `prepareRun` (engine 0.45.0, issue #54) | **The default run window ran over rain padded with blanks.** With `simulationStart` / `End` unset, the run covered the whole span of the rain series, blanks included. A b023 import writes every `[Flow data]` column over the flow record's dates, so a workbook whose flow record starts long before its rain ran those years on 0 mm, and every whole-run figure was distorted. | A hydrology check of an imported workbook; `prepare.window.test.ts` | **Fixed.** An unset end follows the first / last day with rain the model can use (catchment, a rain-source series, corrected CHIRPS or the forecast; a set-aside recorded zero counts), and a run warns whenever a default end leaves out flow or A-pan days. An explicit window still wins. A project whose rain has a value on its span's first and last days runs as before (the examples). The importers also set the window from `[Home]` (issue #54). |
| **C2** | Medium (fits on records with suspect days, or a gauged range entered) | `calibrate/dayFlags.ts`, `calibrate/calibrate.ts` `prepareCalibration`, `run.ts` `runPlausibility` (engine 1.22.0, issue #66) | **Automatic calibration scored every observed day as recorded.** Days the Data checks call suspect (a flat stretch, an outlier) and flood days read off a rating curve extended past its highest gauging (±5 % inside the gauged range on SA weirs, over 40 % beyond it: Wessels & Rooseboom 2009) weighed in the objective like any other, so a fit could chase a stuck logger or an extrapolation (calibration research CR-18/19; Beven & Westerberg 2011). The recession diagnostics (CR-13) read them too. | `calibrate/dayFlags.test.ts`; `calibrate.test.ts` › "calibrate reads the per-day quality flags" (suspect days left out, censoring invariance with a positive control, the recession mask); `provenance.test.ts`, `compare.test.ts` | **Fixed, engine 1.22.0 (issue #66; provisional decision 2026-10-01 keeps the defaults, the hydrologist's confirmation pending; zero-flow stretches changed in engine 1.62.0, C3).** Each day of a calibration record is flagged (model.md §2.10h); by default the fit censors days above the highest gauging (the model only has to reach it) and leaves below-rating, suspect and infilled days out, each configurable in `settings.qualityFlags`; the report shows the fit on all days beside it and a data-quality panel, and the fit record keeps the settings. The recession segments leave flagged days out. The run's calibration statistics, and every run result column, are unchanged, so the regression suite's deviation list doesn't move. |
| **C3** | Medium (fits on records of rivers that stop, or loggers that fail reading zero) | `calibrate/dayFlags.ts` `zeroFlowSuspect`, `flowDayFlags`, `dayQuality` (engine 1.62.0, QF-3; revised engine 1.81.0, issue #507 item 2, and engine 1.84.0, issue #523 A1) | **A long stretch of zero flow was suspect, so the fit never saw the river dry; then (1.62.0 – 1.80.0) every zero stretch was trusted, so a logger that failed reading zero taught the fit a river that dries up more often than it does.** The flow flat-line check (14–90 days by resolution, the cap for zero) put a river that stops for 90 days or more among the suspect days up to 1.61.0. Engine 1.62.0 followed GSIM's flat-line rule, which flags only values above zero (Gudmundsson et al. 2018, ESSD 10:787), but that rule is built for official gauging stations; the client's record is a small private logger that has been known to fail. | `dayFlags.test.ts` › "with no river-stops months, a zero stretch of 30 days is scored and one of 31 is suspect …", "with months listed, a stretch over them is trusted at any length; one wholly outside them is suspect whole …", "the river-stops months allow 30 days beyond them on each side (engine 1.84.0)" (mid-January to mid-May with Feb–Apr, 30 vs 31 days before and after, each side counted on its own, wholly outside at any length, no months, months over the year end, a year at zero), "judges a zero stretch over the whole stored record …", "recordFlowFlags reads the months …", "names zero flow held for more than 30 days over the river-stops months as scored …"; `provenance.test.ts` (the months are a quality-flag change) | **Fixed, engine 1.81.0 (decided by the client's hydrologist 2026-10-10, issue #507 item 2, below; supersedes the 1.62.0 provisional rule); revised engine 1.84.0 (the hydrologist's answer 2026-10-11, issue #90 R5-4, issue #523 A1).** `settings.qualityFlags.zeroFlowMonths` lists the months the river is known to stop (default none). A zero stretch that overlaps them is trusted and scored as long as it runs no more than 30 days beyond them on each side (counted before the first month and after the last separately; 1.81.0 – 1.83.x trusted only a stretch wholly inside them); with months listed, a zero stretch wholly outside them is suspect at any length; with none, a stretch longer than 30 days is suspect (model.md §2.10h). Suspect zero flow is left out by default and the data-quality panel says "check with the client"; an exclusion period stays the manual override. A non-zero flat stretch and outliers stay suspect. The run's `observed_flow_quality` column follows (the same classes). |
| **C4** | Low (how a validation score is judged, never a result) | `calibrate/bootstrap.ts` `scoreBenchmarks`, `calibrate/calibrate.ts` `scored` (engine 1.62.0, CR-5) | **A validation period's benchmarks were built from its own flows.** The mean-flow and day-of-year climatology benchmarks on a split-sample or dry → wet validation period were the validation days' own mean and climatology, so they already knew the flows they were scored on: a benchmark no forecast could be, and harder to beat than the published practice, which builds benchmarks from the calibration period and applies them to the evaluation period (Gründemann et al. 2026, HESS 30:3439). | `bootstrap.test.ts` › "benchmarks built from a calibration period (CR-5, engine 1.62.0)"; `calibrate.test.ts` › "every scored period carries its bootstrap intervals and benchmarks …" (`builtFrom`) | **Fixed, engine 1.62.0 (provisional decision 2026-10-01, to be confirmed by the client's hydrologist).** On the split-sample and dry → wet validation periods both benchmarks come from that test's calibration period (`builtFrom: 'calibration'`; a calendar day it never saw takes its mean); fitted, calibration and other-record periods keep their own (`'period'`). The Fit panel says which. The scores, parameters and every run result are unchanged. |
| **A1** | Medium (Reserve rule-table sites whose natural flow falls below the table's driest point: (100 − P_last) % of months with the percentile from the run, 1 % at the DRM's 99 % point; more with the gazette's curve when the model runs drier) | `reserve/assurance.ts` (engine 0.21.0; model.md §2.9c, §2.9d) | **Below a rule table's driest point the requirement is scaled down with the flow, not held at the drought flow.** Drier than the driest natural point, the requirement is `T_last × V / N_last` (and the low flows the same way), not the full drought flow `T_last`, so those months are easier to meet than a held requirement would make them. The alternative, holding `T_last`, asks a river with less than its driest natural flow for more than the table's ratio. | `assurance.test.ts` › "holds the first EWR above the wettest point and scales the last below the driest"; `lowHighFlows.test.ts` › "… scales the low flow below the driest point"; the evidence report counts those months per site and flags them (G16, issue #71) | **Confirmed by the client's hydrologist 2026-10-10 (issue #90 EWR assurance rules: below the driest point the requirement scales down with the flow, as built); decided from the literature, engine 0.21.0.** Scale with the flow, keeping the table's EWR-to-natural ratio at its driest point, so natural flow still meets its own rules (the invariant). The evidence report prints the months beyond the driest point as a page-1 caution. Holding `T_last` instead is a one-line change and an `ENGINE_VERSION` bump if it is ever wanted, and relaxes the natural-meets-its-own-rules invariant below the driest point. |
| **A2** | Low | `reserve/assurance.ts` (engine 0.21.0; model.md §2.9c) | **A rule table is interpolated linearly between its % points; Sawunyama & Hughes (2010) interpolate on a log scale.** The requirement between two points, and the percentile, move with the natural flow in a straight line, so a month between widely spaced points (80 % and 90 %, say) reads a slightly different requirement than a log reading would. | `assurance.test.ts` › "interpolates the % and the EWR with the same weight"; the invariant "natural flow meets its own rules" needs the same weights | **Confirmed by the client's hydrologist 2026-10-10 (issue #90 EWR assurance rules: read linearly); decided from the literature, engine 0.21.0.** Linear in the % and the flow with one weight, as Pollard et al. (2011) interpolate between the 80th and 90th percentiles: a gazette table has zeros (no log of 0), and the shared weight keeps the invariant exact (plan.md question 17). |
| **A3** | Medium (sites whose modelled natural flow differs from the determination's) | `reserve/assurance.ts` `naturalSource`, `EWR_NATURAL_MAR_TOLERANCE` (engines 0.21.0 and 1.11.0; model.md §2.9c) | **By default a month's natural percentile comes from the run's own natural flow, not the gazette's natural curve.** A model wetter or drier than the determination's natural flow then keeps the table's requirements but moves the months' conditions, so it passes (or fails) months the gazette's curve would judge otherwise. In `run` mode the requirement is also refitted as observed days are added (K1); `table` mode is not. The run warns when its natural MAR is more than ±15 % from a recorded determination MAR; the 15 % is a judgement, not a published standard. | `assurance.test.ts` › "ranks natural flow among the run’s own years …", "reads the requirement off the entered natural curve …", "warns beyond ±15 % only when the percentile comes from the run", "within ±15 % (15 % itself included) there is no warning" | **Confirmed by the client's hydrologist 2026-10-10 (issue #90 EWR assurance rules, B3); decided from the literature and the persona drafts, engines 0.21.0 and 1.11.0.** The percentile comes from the run's natural flow: `run` stays the default, `table` is one setting per rule table (the persona drafts prefer `table` wherever the determination publishes a natural curve). **The ±15 % margin is confirmed** (B3): a warning only, changing no numbers, wide enough not to fire on normal differences between models and tight enough to catch a real mismatch such as a wrong area or PE level (model.md §2.9c). |
| **A4** | Medium (sites with a Reserve rule table) | `settings.ewrChargeSource`, `run.ts`, `network/attribution.ts` (engine 1.3.0, issue #64; model.md §2.9c) | **The daily EWR charge, curtailment and the water account follow the daily EWR at the outlet by default (the pragmatic EWR, or since engine 1.77.0 the DRM TAB file or percentile tables when Daily EWR from selects one), while the Reserve rule table's assessment follows the rule table.** A site can pass its months on the rule table and still charge farms for days below the daily EWR, or the reverse; which one a licence condition should follow is not settled (the open end of quirk Q17). | `ewrMethods.test.ts` › "the EWR charge from the Reserve rule table" (charges against the month's requirement inside complete months, never more than a farm's net impact; months judged the same either way) | **Built (engine 1.3.0, issue #64), off by default; provisional decision 2026-10-01 keeps it; the hydrologist's or the assessor's confirmation pending.** `ewrChargeSource: 'ruleTable'` spreads each complete month's requirement evenly over its days (plan.md question 17). |
| **A5** | Medium (sites with a low-flow requirement and floods in dry months) | `settings.lowFlowMeasure`, `reserve/baseflow.ts` `BASEFLOW_ALPHA` (engines 1.3.0 and 1.6.0; model.md §2.9d) | **By default a low-flow requirement is judged on the month's total volume, so a flood month can pass its low flows while its base flow was short.** The base-flow option uses the Lyne–Hollick filter at α 0.995, one forward pass from engine 1.87.0 (three, Nathan & McMahon 1990, in engines 1.3.0–1.86.0); the choice of measure, α and passes changes which low-flow months fail. | `ewrMethods.test.ts` › "a flood month passes a low-flow table on its total flow and fails it on its base flow", "appending days never changes a completed month’s base flow or low-flow verdict"; `baseflow.test.ts` › "is Hughes, Hannart & Watkins (2003) at a daily step …", "is causal …" | **Decided by the client's hydrologist 2026-10-10 (issue #507 item 6), and the filter checked against the DRM's published method 2026-10-12 (issue #523 D3, engine 1.87.0).** Low flows are judged on the model's simulated total flow (`'total'`, the default), so nothing changes for the client catchment. The off-by-default base-flow option (`lowFlowMeasure: 'baseflow'`, engines 1.3.0 and 1.6.0, issue #64) now separates as Hughes, Hannart & Watkins (2003, *Water SA* 29(1):43) do for daily flows: their equation 1 **once**, forward, β 0.5, **α 0.995** (Smakhtin & Watkins 1997; up to 0.997 in some of their catchments, "the differences are quite small"); they set Nathan & McMahon's repeated passes aside as a further parameter. Engines 1.3.0–1.86.0 ran three passes, which gives less base flow, so a base-flow run could fail low-flow months the paper's separation passes; base flow was never the default. Each month is still filtered over its own days and the 730 before them. Settings names the filter where the "Filter settings unconfirmed" badge was (model.md §2.9d). |
| **A6** | Medium (rule tables with high-flow components) | `reserve/assurance.ts` `countHighFlowEvents`, `EWR_HIGH_FLOW_EVENT_LEVEL`, `EWR_HIGH_FLOW_NATURAL_MIN_SHARE` (engines 0.33.0, 1.9.0 and 1.11.0; model.md §2.9d) | **A high-flow event is found in daily flow by the engine's own rule: at least half the duration at or above half the peak.** Neither the gazette nor the DRM papers say how to find an event in a daily series. On a base flow above half the peak a whole spell counts as one event, a broad, flat flood can satisfy a requirement for an event up to twice its real duration, and the peak is a daily mean the hydrologist converts from the gazette's instantaneous peak (the run warns when natural flow has no event in more than half the water years, a 0.5 that is also a judgement). | `lowHighFlows.test.ts` › "counts a triangular event hydrograph of the stated peak and duration, and not one half as long", "counts a run above the level once, and two peaks with a fall below it between them twice", "warns when natural flow reaches the peak in no more than half the water years …" | **Decided (engine 1.9.0, licensing-authority persona review of issue #46; provisional decision 2026-10-01 keeps it; the hydrologist's confirmation pending).** Half the peak for half the duration, the event in the month of its first day at the peak; whether the level should sit on the base flow instead is open (plan.md question 17). |
| **A7** | Medium (rule tables with high-flow components) | `reserve/assurance.ts` (engine 0.33.0; model.md §2.9d) | **A year is asked for no more high-flow events than its natural flow had, counted per water year, and the DRM's high-flow volumes are not checked.** `required = MIN(perYear, n_nat)` never fails a dry year for a flood it didn't have; the alternatives are to require the events outright in maintenance years only, or to count per month. The DRM's own high-flow volumes (Mm³ per month) would be a third check. | `lowHighFlows.test.ts` › "asks each year for no more events than natural flow had, and meets it when the simulated flow has them", "on random series: natural flow meets its own high flows …" | **Decided (from the literature, engine 0.33.0; provisional decision 2026-10-01 keeps it; the hydrologist's confirmation pending).** Capped by natural events, per complete water year, events only (plan.md question 17). |
| **A8** | Medium (projects whose daily outlet EWR comes from the DRM tables) | `settings.ewrDailySource`, `reserve/dailySource.ts`, `run.ts` `fillPlanOutletEwr` (engine 1.77.0, issue #455; model.md §2.9f) | **A DRM table scaled to the model rests on choices beyond the DRM's own (confirmed by the client's hydrologist 2026-10-10, #90 B1a, B2).** The scale factor is the user's (natural MAR or area ratio; the area is the one the natural flow is made on, the calibration override else the units' areas); the model's MAR is the mean natural flow at the outlet over the historical days, before land cover's reduction and net of natural bed losses; a natural percentile row that rises is read as its running minimum; a negative natural flow reads as 0; below the driest point the Reserve flow scales with q ÷ N₁₀ (as A1). A percentile lookup is daily, so a day's EWR moves with that day's natural flow, unlike the monthly rule tables (§2.9c), and the DRM's tables are built from monthly flows. An ensemble member's EWR follows its own natural flow, so its banded days not met carry the EWR's spread too. | `reserve/dailySource.test.ts` (hand-worked lookups and edges, both scalings, the pragmatic default byte for byte, the Reserve table choice and the total with a third table byte for byte, the fragmented EWRs summing to the outlet's, a resumed run to the bit, calibration on each candidate's EWR) and the fuzz invariants (`testing/fuzz.ts`, a quarter of the random networks, half of those with the third table and a random Reserve table; the Python cross-check `verify/` and scenarios know only the pragmatic EWR) | **Confirmed by the client's hydrologist 2026-10-10 (issue #90 B1a, B2); built in engine 1.77.0, issue #455, off by default (the pragmatic EWR).** B1a: the percentile lookup (the day's natural flow at the outlet placed in the month's scaled natural-flow table, the matching scaled Reserve flow read, linear between points, the wettest Reserve flow above the table, scaled with the flow below its driest point) is the hydrologist's own process. B2: both scalings stay, with the **area ratio the default** for a new source (the blank source, the Settings form and both importers' fallback; a stored source keeps its own choice, so no run moves and no engine version changes). Every run with a DRM source warns which source and s it used and reports them in `summary.catchment.outletEwr`; Settings and the run show the scaled tables (each value × s). The area the ratio uses depends on the catchment area at the logger (#90 B4, open). **The Reserve table read (engine 1.90.0, issue #552): decided by the operator 2026-10-23, the hydrologist's confirmation still owed.** The percentile lookup reads the total Reserve flow (with high flows, the default, which B1a confirmed) or, by the project's choice, the `.rul`'s Reserve flow without high flows; the latter asks for less on a freshet day, so the shortfall, the charge, curtailment and the drought trigger judge flow against a lower requirement. A run on it names the table in its warning, `outletEwr.reserveTable` and the series label. |
| **U1** | Medium (every project with a land unit: runoff from each unit's own rain, Per unit, the only flow generation method from engine 1.109.0, FM2; before it, projects with `settings.unitRain` `perUnit`) | `runoff/unitRain.ts`, `runoff/simulate.ts` `unitNaturalFlow` (engine 1.78.0, issue #482; model.md §2.4h) | **Each unit's rain level rested on provisional calls.** The operator decided them on 2026-10-09 (issue #500, § Decided rules 2026-10-09 below); engines 1.80.0–1.84.0 had built the reference gauge from the issue's original wording instead. From engine 1.85.0: with a reference gauge, every unit's CHIRPS is × 12 monthly factors f, gauge ÷ CHIRPS at one cell (1 in a month under 90 shared days or 50 mm), fitted against the checked gauge rain (§2.4c–§2.4e), then × k_unit = clamp(unit MAP ÷ the unit's mean annual CHIRPS × f over the MAP period, 1991–2020 by default, at least 10 complete years, else every complete year with a warning). Without a reference, k_unit is the flat MAP factor (f = 1); without a MAP the unit takes the catchment's §2.4b factors. Every factor is clamped to 0.25–4 and warns outside 0.5–2. A unit's own gauge gets the catchment's §2.4c/§2.4d checks. A CHIRPS-GEFS forecast is corrected like the unit's CHIRPS; an uploaded one keeps the MAP ratio. CHIRPS that averages 0 mm a year is skipped as unusable. **Still open:** the fit's cell is the reference unit's centre, not the gauge's own (rain gauges have no map location yet); a unit MAP from a grid is a mean over the grid's own years, and k_unit carries any difference from the MAP period (the WAAS surface names no common period, model.md §2.4h *The MAP's own period*); the EWR is split by each unit's natural MAR from engine 1.105.0 (FM1, ES1 below; engines 1.94.0 – 1.104.x only when `settings.ewrSplit` asked for it). **Closed in engine 1.105.0 (issue #616):** the land-cover low-flow threshold, which followed the flow shares, not the unit's own runoff, is now q = the unit's natural MAR share × Q75 (FM1). | `unitRain.test.ts` (each rule, the clamp, the fallbacks, forecast days), `unitRain.reference.test.ts` (the reference fit, its minimums, clamp and band, k_unit), `unitRain.invariants.test.ts`; `verify/` cross-checks §2.4h | **Pending the hydrologist on the MAP period, the reference cell and rain-source days in the fit; the decided rules are built in engine 1.85.0 (issue #500). From engine 1.105.0 the EWR is split by each unit's natural MAR under both methods (FM1; its MAR period provisional, ES1).** In detail: the MAP period and the unit MAPs' own years (k_unit carries any difference between them), the reference cell (the reference unit's centre stands in for the gauge's own cell, 1b), and whether a §2.4e rain-source period's days belong in the reference fit (model.md §2.4h *Still provisional*, followups.md § Hydrologist); and, **needs the hydrologist** (engine 1.114.0, a unit's CHIRPS driver, model.md §2.4h *CHIRPS as a unit's driver*), two calls made without them: a bias-corrected driver with a MAP and no reference gauge takes the catchment's §2.4b factors × k_unit, and a station pairing (`correctAgainst`) is not a source of that correction, so a project whose only point records are stations runs such a unit raw; the period of the natural MAR shares, which now also set the land-cover low-flow threshold (closed in engine 1.105.0, issue #616, FM1), is ES1's. The rules above were decided by the operator on 2026-10-09 and built in engine 1.85.0 (issue #500). Off by default until engine 1.109.0, on for every project with land since (FM2). **Not an erratum for 1.80.0–1.84.0:** those engines used × unit MAP ÷ the reference unit's MAP with a reference gauge set. That was the method as documented at the time, marked provisional here in U1 and on each such run's own warnings, not a departure from a documented method (engine-errata.md § An erratum is a bug), and per-unit rain was off by default. Whether any production run used it is for a query to confirm (followups.md § Blocking releases); if one did, it gets an errata row under docs/legal/known-defect-procedure.md. |
| T1 | Low (tests) | `run.test.ts` | The skipped client catchment suite read its absent fixtures while vitest collected tests, which crashed `pnpm test` on any clone without `data/`. | `pnpm test` on main | **Fixed** (it now reports one skipped test). |
| **FM1** | Medium (every run with a unit of land: its EWR shares, so each unit's EWR requirement, every inner EWR site's requirement and shortfall, the charge, curtailment, hands-off EWR flows and the drought restriction's EWR trigger at a gauge; from issue #616 also, under Fragmentation, each unit's flow, and under both methods the land-cover low-flow threshold and the senior users' claims) | `network/ewrSplit.ts`, `run.ts` `planUnitShares` and `seniorClaims`, `network/landcover.ts`, `runoff/simulate.ts` `ewrShareRunoff`, `calibrate/calibrate.ts`, `legacy/flowShares.ts` (engine 1.105.0, issues #615 and #616; model.md §2.5, §2.5b) | **Fragmentation split the EWR, and the flow, by a share that has nothing to do with where the water comes from.** b023's [Fragmented flow] and [Fragmented EWR] are the natural flow and the EWR × each farm's fragmentation share (area, Hi/Lo MAP or a hand-entered value), and engines up to 1.104.x did the same, the EWR unless `settings.ewrSplit` asked for the natural MAR under Per unit, where it was a no-op under Fragmentation. A wet headwater unit and a dry valley unit of the same area made the same flow and carried the same part of the EWR, so the units above an EWR site were asked for a requirement that didn't follow the natural flow they make. Hi/Lo and hand-entered shares could also add up to more than 1, which engines 0.27.1 – 1.104.x had to refuse (`overAllocationError`, errata ER-4). The client: the EWR is split one way only, by each unit's natural MAR, under Fragmentation the Per unit setup gives the natural flows (issue #615), and the flow follows the same shares (issue #616). | The client's requests (issues #615 and #616) and the operator's decisions in issue #619 (shares from each unit's own natural runoff, which add up to 1; units on the catchment rain run, with a note; #615 and #616 released together). | **Changed (client decision), engine 1.105.0.** Not an erratum: engines up to 1.104.x did what was documented. Each unit has one share, its own natural MAR ÷ the units' total, under both methods; under Fragmentation the run also runs GR4J once per land unit on the Per unit forcing for the shares only, so the shares are Per unit's to the bit. The share splits the EWR (#615) and, from #616, the catchment's flow under Fragmentation (I = natural × share, so the units' runoff adds up to the natural flow every day), the land-cover low-flow threshold (q = share × Q75, closing U1's open point) and the senior users' claims (§2.7c). So the EWR and the flow use the same shares: at an inner EWR site or a hands-off EWR flow the requirement ÷ the natural flow reaching it is the outlet's ratio. A unit on the catchment rain (rule 4) takes its area's share, named in the run's one note; no runoff over the period, natural flow supplied without the units' runoff (`runModelWith`) and a resumed run whose snapshot pinned none give the area shares; no land unit gives every share 0, with a note. The shares add up to 1 by construction, so the over-allocation refusal is gone from the run and from scenarios; `legacy/flowShares.ts` keeps it only for evidence nomination of an older run. `settings.ewrSplit` is retired (migration 265), and `settings.flowShareMethod`, `settings.hiLoSplit` and the node fields `areaHiKm2`, `areaLoKm2` and `flowShareManual` with it (migration 266, with a History event per project that used them; W3 closes for new runs). A stored Hi/Lo or Specific method runs on the natural MAR shares with one run note; Area needs none (with every unit on the catchment rain the shares are the area shares). Calibration refills each candidate's shares, the senior claims made from them and the daily outlet EWR; a fit records the share runs' forcing (`FitRecord.forcing.shareRain`, `shareRainChanged`). Adds no column to the client regression suite's deviation list: that suite feeds the workbook's own natural flow (`runModelWith`) without the units' runoff, so the shares fall back to the area shares, which is b023's Area method, the one every client extract uses, and its flow and EWR columns still match b023's (checked green against the current extract, 2026-10-28). A run from rain departs from b023's [Fragmented flow] and [Fragmented EWR] by this finding. Pinned by `run.ewrSplit.test.ts` (both methods the same to the bit, Fragmentation's flow split by the shares, the area shares on rule 4, Σ Y = the EWR, the fallbacks, no land unit, calibration's refill, resume, the retired setting), `outlook.unitRain.test.ts` (a re-run outlook member takes the base run's shares), `compare.test.ts` and `scenario/overrides.test.ts` (the retired fields), and the invariant `checkEwrSplit` (flow share = EWR share, and under Fragmentation runoff + land-cover reduction = natural × share every day); `verify/` writes it from model.md §2.5 and §2.5b. |
| **FM2** | Medium (every project that ran Fragmentation, the default until engine 1.109.0: its natural flow, each unit's runoff, every flow downstream and every result that reads them; its fit's parameters) | `runoff/simulate.ts` `gr4jNaturalFlow`, `project.ts` `resolveUnitRain`, `runoff/area.ts`, `calibrate/calibrate.ts`, `calibrate/provenance.ts` `fitFlowMethod`, `calibrate/zones.ts`; backend migration 286 (engine 1.109.0, issue #658; model.md §2.4h, §2.5) | **Fragmentation ran GR4J once on the catchment rain and split its flow between the units.** A wet headwater unit and a dry valley unit made runoff from the same rain per km², however their own gauges, MAPs or stations differed; the unit shares (FM1) followed each unit's own rain, the flow they split did not. The glossary gives a hydrological unit its own area, MAP and rain (§7), and GR4J is nonlinear, so one run on the mean rain is not the sum of the units' runs. The client asked for Per unit as the only method (issue #658). | The client's request (issue #658); documented hydrology (each unit's runoff from its own rain, model.md §2.4h). | **Changed (client decision), engine 1.109.0.** Not an erratum: engines up to 1.108.x did what was documented. Every land unit runs GR4J on its own rain; absent, null and the retired `catchment` settings run Per unit, keeping the stored gauge MAP, MAP period and reference gauge; migration 286 stores `perUnit` on every project with a `settings.flow_method_reset` History event, and the API stores a `catchment` it is sent as `perUnit`. What moves on a project that was on Fragmentation: `natural_flow` (Σ of the units' runs), `rain_used` (the units' rain, area-weighted), each unit's `runoff` (its own GR4J runoff, `rain_unit` and `runoff_natural` added), and everything downstream of them; `rain_areal` is no longer written (the areal factor applies to the units on the catchment rain only); the catchment area is the land units' sum, so `calibration.catchmentAreaKm2` is ignored whenever a unit has land, with a warning, and everything read on that area moves with it where the two differed (the daily outlet EWR's `'area'` scaling s, the WR2012 check's mm, the runoff coefficient, the water account's area); calibration zones apply whatever the stored mode (the `calibration.zone.needsPerUnit` warning is gone); a seasonal outlook member carries each unit's season. A project whose units have no rain of their own runs each on the catchment rain (rule 4), which matches the old flow up to float rounding when the override equalled the units' sum. A fit made under Fragmentation (forcing without `unitRain`, engine before 1.109.0) reads "Parameters not fitted for this method": refit. Fragmentation's share runs, `summary.shareRain` and `shareRainChanged` are gone; an older run keeps its record. The fallback for a unit with no rain of its own is FM3. Adds no column to the client regression suite's deviation list: that suite feeds the workbook's own natural flow (`runModelWith`), not GR4J (as FM1). Pinned by `unitRain.test.ts` (absent, null and `catchment` run as `perUnit` to the bit, on random networks too), the Per unit golden cases (`unitRain.golden.test.ts`, `stationForcing.test.ts`, unchanged; the no-setting case re-pinned), `run.ewrSplit.test.ts`, `stationForcing.test.ts` (an older Fragmentation fit's caveat), `zones.test.ts`, `backend/src/db/migration-286.db.test.ts`; `verify/` runs Per unit always (probe `fragmentation-retired-unset`, a mutant that keeps Fragmentation). |
| **FM3** | Low (land units with no rainfall station, own gauge, MAP or CHIRPS of their own) | `runoff/unitRain.ts` `unitRainRecipes` rule 4; frontend `settings/flowGeneration.ts` `unitsOnCatchmentRain` (Run readiness) (engine 1.109.0, issue #658; model.md §2.4h) | **A unit with no rain of its own runs on the catchment rain.** With Per unit the only method, such a unit takes rule 4 (the catchment forcing × the areal factor), so its runoff per km² is the catchment's and its share follows its area. The other choice was to refuse the run until every unit has rain of its own. | Issue #658 proposed it; Fragmentation ran every unit this way, so a project keeps running. | **Pending the hydrologist's confirmation (issue #658):** built provisionally. The run warns per unit, and Run readiness and the Flow generation panel list the units, rather than blocking the run. Confirm, or ask for the run to be refused until each unit has rain of its own. Pinned by `unitRain.test.ts` (rule 4) and `run.ewrSplit.test.ts` (units on the catchment rain take their area shares). |
| **V1** | High when it hits (every figure of a farm's assurance of supply: reliability, failure runs, annual measure), rare (JIT timing: seen once in CI, never on an idle run) | `network/reliability.ts` `nodeReliability` (engine 0.32.0 – 1.33.x, issue #192) | **A V8 miscompile gave a farm another farm's assurance figures under its own id.** On Node 24 (V8's Maglev tier, also seen with TurboFan alone, more rarely), `nodeReliability`'s day loop was compiled for on-stack replacement once and the code re-entered on later calls, which then read the `demand` and `supplied` of the node it was compiled for. `summary.supplyAssurance.reliability[i]` came out with node *j*'s sums, demand days, ratios, annual reliability and failure runs while its `nodeId` and every daily series stayed right, so nothing else noticed. It surfaced as a one-off CI failure of the prefix-stability test on the Sandspruit example. It is a V8 bug, not an engine one, but it reached saved runs. | Reproduce on Node 24: `node --deopt-every-n-times=2900` (also 2600, 1500, 5000, 3500) running the Sandspruit example through `runModelChecked` 15 times and comparing `supplyAssurance` with the first run: the old form differed in 30 of 40 runs (`backend/src/model/assurance-jit.perf.test.ts` is the same stress as a test). A plain sum of `n.demand` taken just before each call was always right: the fault was in the compiled loop, not the input. | **Worked around, engine 1.34.0.** The day loop is its own function (`tallyWindow`) that takes the series as parameters, with the month and water-year tallies in typed arrays, and the two other loops of the same shape (a long loop over an object argument's series, once per node or site) take their series as parameters too: the stress grid's (`addToCells`) and the water account's per-site EWR sums (`ewrOver`). The figures are the same to the bit (43 runs' `supplyAssurance` compared byte for byte). Under the same stress it failed 0 of 88 full runs (the old form 34 of 64 over the same sweeps). Reading the arrays into locals first, or through a module-level holder, did **not** help (the holder made it worse). The durable guard is the new `assurance` self-check (`checkSupplyAssurance`, model.md §6 Verification): every saved run's assurance is redone from its own daily columns, so a return of the fault fails the run's self-checks rather than passing silently; under the stress it flagged the old form with the node, its figures and the true sums. The stress test runs in the opt-in `perf` project (`pnpm test:backend:perf`), since it is timing-dependent and slow. Reporting it upstream to V8 is open (issue #232): the report is drafted in [upstream/v8-maglev-osr.md](./upstream/v8-maglev-osr.md), and `pnpm test:backend:v8-osr` reruns this stress against the pre-fix loop on any Node binary. |
| **V2** | Medium when it hits (a unit's EWR required, met and outflow volumes in `summary.unitEwr`, which the EWR page's map card reads; no daily series and no other figure), rare (garbage-collection timing: reproduced only under `node --stress-compaction`; four CI failures of tests that compare two runs of one input are thought to be it) | `network/unitEwr.ts` `unitEwrMet` (engine 1.116.0 – 1.126.0, issue #973) | **A unit's three EWR volumes came out as another unit's, under its own id. It is a fault of V8's Maglev compiler in code entered by on-stack replacement; it is a V8 bug already fixed upstream, in Node 24.23.0 (below; confirmed on 2026-12-26 on linux/x64), and it is not V1's.** On Node 24, under compaction stress, a run now and then gave unit `a` (the first row) the required, met and outflow volumes of unit `b` (the second) to the bit, while `a`'s count of days not met stayed its own and `b`'s row and every daily series were right. In the old code one read of `u.shortfall[t]` fed both the met volume and that count, so the loop did not read `b`'s arrays: V1's fault (a loop compiled for one node re-entered for another) would have moved the count too. A copy of the loop's three sums taken into a typed array just before the result object was built held `a`'s own, right values in every wrong run (5 of 5), so the sums were right and the result object's three float fields were not; the integer field always was. The pattern (float fields wrong, integer field right, compaction the trigger, V1's deopt stress silent) points at float values going wrong around garbage collection between building `a`'s row and `b`'s, not at the loop. Nothing here shows which V8 component does it, whether it happens without the stress flag, or that the four CI failures (the allocations baseline fuzz, the stored-run reproduction test, the warm-start capture check twice) were this: their messages did not name the field. It did not need a warm process: 2 of 12 first runs of an input were wrong. **Narrowed on 2026-12-25 (old loop from `d6b71ea83^`, same stress).** *Which tier:* Maglev. With `--no-maglev` the old form never failed, with `--no-turbofan` it still did, and with `--jitless` or `--no-sparkplug` it behaved as that predicts (counts in the next column). *How the code is entered:* by on-stack replacement in the day loop, compiled in the background: `--no-use-osr`, `--no-maglev-osr` and `--no-concurrent-recompilation` each stop it. `--trace-deopt` shows the Maglev OSR code of an anonymous function leaving for the interpreter with "Insufficient type feedback for object literal", so the row itself is built by the interpreter after a deoptimisation that turns the loop's three float sums into heap numbers; the integer count needs none. *It needs lazy feedback allocation:* `--no-lazy-feedback-allocation` stops it. *When the value changes:* a probe read row `a`'s required volume inside `b`'s callback: right before `b`'s loop, right after `b`'s loop, and `b`'s value immediately after `b`'s object literal was built (6 of 6 wrong runs). So nothing is read wrongly and no garbage collection is needed between the rows: building `b`'s row writes over the storage `a`'s float fields point at, which is how two objects behave when they share V8's boxed doubles. That sharing is inferred from the timing, not seen in V8. *Garbage collection's part:* `--stress-compaction` is needed in every test here (without it 0 of 720, and 0 of 360 with `--single-threaded-gc` alone), but it is not a race with the collector's helper threads: adding `--single-threaded-gc` raises the rate from 3–5 runs in 100 to about 30, and `--no-incremental-marking`, `--no-allocation-site-pretenuring`, `--no-maglev-object-tracking` and `--no-flush-bytecode` leave it failing. *Node versions:* 24.15.0 and 24.22.3 fail alike; 26.15.1 did not fail (0 of 120 under the stress that gives 37 of 120 on 24.15.0), which says a newer V8 lacks it or hides it, not which. *Why the shipped form holds, as far as this shows:* `unitEwrOver`'s own result object is read and dropped before the next one is built, so nothing keeps an object from the literal beside the loop while that literal runs again; the form that returned an array held its floats unboxed. *Matched upstream (2026-12-25, confirmed 2026-12-26, [upstream/v8-maglev-deopt-heapnumber.md](./upstream/v8-maglev-deopt-heapnumber.md)):* V8 issue 547819997, Maglev deopt frames handing the same HeapNumber to every object they rebuild, fixed by V8 commit `7d5eb1df2a72` and backported into Node 24.23.0 and 26.12.0. V8's regression test for it reports the bug on Node 24.15.0 and 24.22.3 and not on 26.15.1, the boundary the engine's fault has, so 26.15.1 is clean by that backport and not by its newer V8 (Node 26.9.0, same V8, is reported failing in nodejs/node#66457, which also failed with no stress flag on arm64). The standalone engine reproduction built there gave 27 wrong runs of 120 on 24.22.3, 25 of 120 on 24.15.0 and 0 of 120 on 26.15.1. *Confirmed on 2026-12-26 (linux/x64):* on Node 24.23.0, the first release with the backport, and on 24.24.0, V8's regression test reports no bug and that reproduction gave 0 wrong runs of 480 on each, against 52 of 240 on 24.22.3 and 32 of 120 on 24.15.0 in the same sitting. The repo now holds its own Node at or past 24.23.0 (`engines`, `.tool-versions`, `scripts/guards/check_node_floor.mjs`); the Lambdas' managed runtime cannot be pinned, so the API, worker and assistant log their Node version at each cold start ([deployment.md § The Lambdas' Node version](./deployment.md#the-lambdas-node-version)), and which patch production runs has not been read yet. The workaround and `checkUnitEwr` stay: a browser runs the engine on its own V8. *Still unknown:* anything on arm64 (the Lambdas' architecture; no run was made there); which V8 change introduced it; why compaction stress is needed and whether production (no flag, a long-lived Lambda) can ever meet the same state; whether a one-unit run can be hit (by this timing a later run would have to overwrite an earlier run's row, which a hash taken straight after each run cannot see; not tested); and a standalone reproduction (a 60-line loop-and-literal script never failed in 600 rounds; the full run is still needed). | Node 24.22.3, linux/x64, `node --stress-compaction`, the invented catchment's three warm-start variants run plainly and capturing on four days, each compared with a first run (4 processes of 180 runs each time). Old form: 21 of 720 in the first sweep and 20 of 720 in the second, every one `a` holding `b`'s three volumes with its own day count, the rest of the output the same. Old form with the sums also copied to a typed array: 5 of 720, the copies right each time. Old loop in its callback returning the four numbers as an array, the rows built in a second pass: 0 of 720. The form shipped: 0 of 720, twice. Without the flag: 0 of 180. `--deopt-every-n-times` (V1's stress), `--stress-maglev`, `--always-osr`, `--no-maglev`, `--no-turbofan` and `--gc-interval=2000` showed nothing, and `unitEwrMet` alone on synthetic units never failed (0 of 1 800 calls): it needs the full run around it. `backend/src/model/unit-ewr-jit.perf.test.ts` is the stress as a test. **2026-12-25, old form, wrong runs of runs made** (4 processes of 60 or 90 runs with `--stress-compaction`; 2 of 60 where `--single-threaded-gc` is added, unless a count says otherwise; Node 24.22.3 unless named). `--stress-compaction` alone: 12 of 240. With `--jitless`: 0 of 360. `--no-maglev`: 0 of 360. `--no-turbofan`: 9 of 360. Both off: 0 of 360. `--no-sparkplug`: 2 of 360. `--no-use-osr`: 0 of 360. `--no-flush-bytecode`: 4 of 360. `--no-lazy-feedback-allocation`: 0 of 360. `--single-threaded-gc`: 109 of 360. With `--stress-compaction --single-threaded-gc` and: `--no-maglev-osr` 0 of 120; `--no-lazy-feedback-allocation` 0 of 120; `--no-concurrent-recompilation` 0 of 120; `--no-incremental-marking` 8 of 120; `--no-allocation-site-pretenuring` 36 of 120; `--no-maglev-object-tracking` 38 of 120; `--no-flush-bytecode` 2 of 120; Node 24.15.0 37 of 120; Node 26.15.1 0 of 120; the shipped form 0 of 360; the timing probe 6 of 240, all six as described. The old loop and row in a named top-level function: 84 of 360. No flag: 0 of 720. `--single-threaded-gc` alone: 0 of 360. In every wrong run row `a` held row `b`'s three volumes and nothing else in the output differed. | **Worked around, engine 1.126.1; the reason it works is inferred.** The day loop is its own function (`unitEwrOver`) and `unitEwrMet` builds each row from the numbers it returns. That rests on the counts in the previous column (0 of 720 against about 20 of 720), not on leaving a shape known to be bad: both forms that never failed build the row away from the loop, and that is all that is known about why. The sums are the same to the bit; the version moves to mark the fix for the erratum (ER-47 in [engine-errata.md](./engine-errata.md), which flags runs made on 1.116.0 … 1.126.0). The durable guard is `checkUnitEwr` (model.md §6 Verification), part of the `reports` self-check: every saved run's `unitEwr` is redone from its own `ewr_cumulative`, `ewr_shortfall` and `outflow` columns, so a wrong row fails the run's self-checks rather than passing silently. It guards this summary only. The shape at risk, by what the narrowing shows, is an object with float fields built in the same function as a day loop long enough for on-stack replacement, and kept while the same code builds the next one. The drought restriction summary's per-unit and per-user rows (`run.ts` `restrictionSummary`) had exactly the old shape, an inline per-unit callback with the day loop and the row together, and now take their sums from `restrictedCutOver`, a function of their own (2026-12-25; the figures are the same to the bit, so no version change); `checkDroughtRestriction`, one of the run's self-checks, already redoes every float in them. That old shape has not been seen to fail: the first stress catchment has no restriction, and on the second (a drought restriction on two farms and two Priority users, added to `unit-ewr-jit.perf.test.ts` the same day) the old callbacks gave 0 wrong runs of 360 under `--stress-compaction --single-threaded-gc`, where the old unit EWR loop gave 105 of 360 on the same catchment, all in `unitEwr`. It is not only callbacks: the old loop and row moved whole into a named top-level function, its row kept, failed 84 of 360 runs under `--stress-compaction --single-threaded-gc`. So every function that carries a float sum out of a long day loop into an object it returns, where the caller keeps that object while the function runs again, is exposed under that stress. The engine was swept for that shape on 2026-12-25: [§ Day loops and kept objects](#day-loops-and-kept-objects-v2-issue-973) has the criterion, the list and what is still open. The stress test runs in the opt-in `perf` project (`pnpm test:backend:perf`); its unstressed half is in `pnpm test`. The tests that compare two runs now name the field, series and day that differ ([testing.md § When two runs of one input differ](./testing.md#when-two-runs-of-one-input-differ)). |
| **L1** | Medium (licence applications that insert a priority other water user on a reach) | `scenario/overrides.ts` `classifyOp` (engine 1.35.0, issue #73; [scenarios.md § Classification](./scenarios.md), [model.md §2.7c](./model.md)) | **A new priority water user inserted above existing farms is classed as a changed assumption, not the applicant's proposal.** A priority other water user curtails the farms upstream of it, which must pass its demand (model.md §2.7c). Whether a new use may rank above existing lawful use is the licensing authority's call, so the engine does not let an applicant's `node.insert` of one count as their proposal: it is a baseline change (a changed assumption). A non-priority user, a dam or a pump inserted on the reach is the proposal. | `overrides.test.ts` › "classifies a move of the own land-free leaf as the proposal, … an insert as node.add" | **Decided (conservative, engine 1.35.0; Needs hydrologist).** Baseline until the hydrologist (and the authority) say whether a new priority use placed above existing farms is the applicant's to propose; if it is, `classifyOp` classes it as a proposal and the curtailment it causes becomes the application's effect. |
| **L2** | Medium (capped runs whose licences state months of use or a maximum rate) | `allocations/mode.ts` `dailyLimits`, `network/simulate.ts` `capRoom` (engine 1.37.0, issue #72; model.md §2.12a) | **The cap applies a licence's months of use and maximum rate to every surface draw, the farm's own dam included, never to water going into the dam.** (A day with no licence of the source in force isn't capped at all, its use not counted: engine 1.70.0, provisionally, below.) Two halves. What is limited: the draws, from the dam, the river pump and a water user's river take. What is not: water going *into* the dam, the river inflow and diversion (K, M, O), off-take water sent to the dam (`XtoDam`) and transfers in. A licence's months and rate usually name the abstraction from the river (filling a dam in winter to irrigate in summer), so this reads a winter-fill licence the other way round: a licence for months 4–9 at 200 000 m³ a year, on a farm with a 100 000 m³ dam and 500 m³ a day of summer demand from October to March, gives about 91 000 m³ of deficit, a dam that spills and about 0 m³ of modelled use, while filling the dam in summer stays unlimited. For the impact downstream and on the Reserve that understates the farm's use, so it is **not** the conservative reading; limiting the river-side takes and the inflow to the dam instead would let the farm draw its stored water in summer. The days no allocation of the source is in force on were the other half (before 1.70.0 the daily limit was Infinity on them while the year's budget still counted the out-of-force licence's share, so a licence for months 6–8 at 0.01 m³/s valid October to March put half its volume in the budget, which the farm could take from April at any rate); engine 1.70.0 settled it provisionally (#393, #90 Q24): those days aren't capped and their use doesn't count, so the half is the October–March days' budget and April–September is the unit's modelled demand. | `mode.test.ts` › "takes nothing outside the months of use, and as before inside them", "takes at most the maximum rate × 86 400 a day, and the rate binds", "gives 0 in a month no in-force allocation may use, and no limit on a day none is in force" | **Needs hydrologist (engine 1.37.0, issue #72, #90).** Every surface draw counts, as the cap already counts every dam draw as surface use (§2.12a, followups.md § Allocations), and inflow to the dam doesn't; the other reading (the river-side takes and the dam's inflow limited, the dam's own draw free) is a change to where `sRoom` applies in `simulate.ts`, an `ENGINE_VERSION` bump if the hydrologist prefers it. The out-of-force days: provisionally settled in engine 1.70.0 (uncapped, use not counted; § Provisional decisions 2026-10-03). |
| **W1** | Medium (full-allocation runs of a unit with a domestic or municipal demand object whose registered volume is below its demand) | `allocations/mode.ts` `planAllocations`, `network/demandObjects.ts` `planObjects` (engine 1.44.0, issue #123; model.md §2.7f, §2.12a) | **A full allocation rescales a domestic or municipal object below its basic-needs floor unless a restriction is in force that day.** The client's rule (issue #90 Q13) is that a *restriction* never cuts domestic supply below 25 l a person a day. A restriction what-if (the demand factor below 1) holds the floor, and on a full allocation it holds it on the registered use: from engine 1.70.0 (issue #90 Q29, model.md §2.7f, §2.12a) the allocation scales the object first and the restriction then cuts that, so a restricted object keeps MAX(KF × d × f, MIN(floor, KF × d)), the floor the drought restriction rule keeps too (engine 1.44.0–1.69.0 kept MAX(KF × its restricted demand, MIN(floor, its restricted demand)), which could ask for more than was registered). A full allocation alone is not a restriction: it scales the unit's whole demand, the object included, to the registered volume, 0 in a year with nothing registered, and the day's floor (MIN(floor, demand)) shrinks with it, so the results never show such a day below basic needs. Schedule 1 domestic use and the basic-human-needs Reserve (NWA s16) are not licensed uses, so reading them as "the registered use" is a policy call nobody has made. The drought restriction rule (engine 1.54.0, model.md §2.7i) cuts the demand the plan holds, which on a full-allocation run is already KF × d, so it keeps MIN(floor, KF × d), as a `demand.scale` cut does from engine 1.70.0 (before, a domestic object with floor 25, demand 30 and KF 0.5 kept 15 m³/day under a 20 % drought cut but 25 under a `demand.scale` 0.8 on the same day). What is left to decide is the full allocation alone. | `run.basicNeeds.test.ts` › "with a full allocation" (the restricted cases hold the floor; "without a restriction, rescales the whole demand…" pins the current reading) | **Needs hydrologist (engine 1.44.0, issue #123).** Two options: (a) hold the floor after the allocation factor on every day, so a full allocation never takes domestic use below 25 l a person (the unit's demand then exceeds its registered volume by what the floor holds, as on a restricted day); (b) keep the rescale, and report the floor from the demand before the allocation factor so a scaled-away floor shows as days below basic needs. Either is a change to `planAllocations` or the floor reporting and an `ENGINE_VERSION` bump. |
| **R2** | Low (units with a demand on a river abstraction of its own, engine 1.65.0) | `network/riverSource.ts` `riverTakesDay`, `network/simulate.ts` (engine 1.65.0, issue #344; model.md §2.7j) | **A demand's own river abstraction beside a unit's dam runs on new modelling choices (confirmed by the client's hydrologist 2026-10-11, #90 R2).** b023 has no such abstraction (with no water source set the run is the workbook's), so these are not workbook departures but new modelling: the abstractions take after the dam side, from the flow passing the dam with its spill, release and returned seepage, before the unit's return flows and its river off-takes; they keep the unit's hands-off flow (the EWR only when it says so) and the priority users' requirement; they share the river by the unit's supply order (§2.7f, with #343's ranks), pro rata within a level; a pool at the pump starts full and refills only from the flow above what must pass after every take of the day; from engine 1.86.0 it is storage only, with no area, no rain and no evaporation (before, it lost open-water evaporation from an area estimated from its capacity, 7.2 · C^0.77, b = 0.7). | `run.riverSource.test.ts`, the fuzz invariants and the Python cross-check (`verify/`) | **Confirmed as built by the client's hydrologist 2026-10-11 (issue #90 R2; engine 1.65.0, issue #344):** the day order stands: the dam serves its own demands first, then the river abstractions take from the river below it, its spill included, before the unit's return flows and off-takes, leaving what the unit's pump must leave; priority follows the supply order and ranks. The EWR is kept at the abstractions only in a scenario (#90 R4). A different order would be a change to `simulate.ts` / `riverSource.ts` and an `ENGINE_VERSION` bump. **Pools settled (2026-10-11, #90 River-abstraction pools; engine 1.86.0, issue #523 B2):** a pool is storage only: it holds up to its capacity with no rain and no evaporation, so it has no area; the evaporation term, the `river_pool_evaporation@` series and `poolEvaporationM3` are gone (runs with a pool and an A-pan move, model.md §2.7j *Storage only*). |
| **R3** | Low (units with a crop supply table, engine 1.73.0) | `network/cropSupply.ts`, `network/simulate.ts` (engine 1.73.0, issue #408; model.md §2.7k) | **A unit's crop demand split by share between its dam, the river and another unit's dam runs on choices the hydrologist hasn't confirmed.** b023 has no such table (without one the run is the workbook's), so these are not workbook departures but new modelling: fixed shares, each source asked for its share only (a source's shortfall is a deficit, not passed on); another unit's dam gives the same day after its own unit's dam side and release, from the storage above dead storage, before its spill, pro rata between the units drawing on it; only a dam upstream or on another branch (one the unit drains into is refused); no conveyance losses on the pipe. | `run.cropSupply.test.ts`, the fuzz invariants and the Python cross-check (`verify/`) | **Needs hydrologist (engine 1.73.0, issue #408):** confirm each choice (open question 17). A cascade between the sources, pipe losses, or a dam downstream pumping up is a change to `simulate.ts` / `cropSupply.ts` and an `ENGINE_VERSION` bump. |
| **R4** | Low (reaches with bed losses, engine 1.75.0; the natural flow net of them, engine 1.76.0) | `network/reachLoss.ts`, `network/simulate.ts`, `run.ts` `otherUsers`, `assessEwrRules`, `naturalAtOutlet`, `calibrate/calibrate.ts` (engine 1.75.0 and 1.76.0, issue #444; model.md §2.6b) | **Bed losses in a reach run on choices the hydrologist hasn't confirmed, and the pragmatic EWR is passed down whole, so a site below a losing reach can fall short of it with no development.** b023 routes every outflow whole (with no losses set the run is the workbook's). The choices: a share of the flow with a daily cap, MIN(cap, f × outflow), f ≤ 1 (f = 1 with a cap is WRSM's fixed Bedloss; over half without a cap warns); the lost water leaves the catchment and never returns as baseflow; a priority user's claim grossed up for the reaches on its way, the pragmatic EWR's fragments not (it is a fixed flow at the outlet, set knowing the losses). **Decided (engine 1.76.0, operator, pending the hydrologist):** the losses belong to the river, not the development, so a natural flow is read net of them: a Reserve rule table's natural curve and monthly volume at its site from the units' runoff routed down net of the natural losses, and the WR2012 check and the calibration's MAR penalty from the natural flow at the outlet net of them, as WR2012's naturalised flows are net of WRSM's Bedloss. A rule-table site below a losing reach no longer falls short with no development, and a fit with the WR2012 penalty counts a loss once. **Still open:** the pragmatic EWR is a fixed flow at the outlet, passed down whole, so with losses above the outlet an undeveloped catchment can fall short of it (charged to no unit) unless it is set knowing them. | `network/reachLoss.test.ts`, `run.reachLossNatural.test.ts`, the fuzz invariants (`testing/fuzz.ts` `addReachLosses`) and the Python cross-check (`verify/`) | **Answered by the client's hydrologist 2026-10-11 (#90 R4):** the three choices stay (the lost water leaves the catchment; a Priority user's claim grossed up across losing reaches; natural flow read net of the natural losses), and none of the loss returns as base flow by default. **The EWR stays unadjusted** (not capped at the natural flow net of the losses) **and is never applied in the baseline**: there it is assessed and reported, and the rules that keep water for it (a pass-inflow release up to the EWR, a unit's or an off-take's hands-off EWR, the drought restriction's EWR trigger) run only in a scenario. **Built with engine 1.84.0 (issue #523 B4):** `withoutEwrKeepingRules` / `baselineEwrRules` (`reserve/ewrReleaseRules.ts`); the backend refuses them in a save (`ewr_rule_scenario_only`), drops them from every baseline run's input (`runs/execute.ts`) and migration 220 switched off the stored ones, recorded on each project's History ([scenarios.md § The EWR-keeping rules](./scenarios.md#the-ewr-keeping-rules-are-a-scenarios-issue-523-b4); guard `reserve/baselineEwr.test.ts`: a baseline run bit-identical with and without them). The engine's results for a given input don't change, so the client catchment regression suite doesn't move (its extract holds none of them). The run still warns about the pragmatic EWR when bed losses are on, so an undeveloped catchment's shortfall below a losing reach is reported, not hidden. **Built with engine 1.86.0 (issue #523 B1):** a unit's base-flow loss and gain (`baseflowLossM3Day`, `baseflowGainM3Day`, migration 222, `network/baseflow.ts`; [model.md §2.6b](./model.md) *A unit's base-flow loss and gain*). Every day the unit loses MIN(loss, its runoff I) to groundwater, out of the catchment, and gains a fixed volume from outside it, before its runoff reaches the river or its dam; so the hydrologist can return lost water as base flow where it reappears, which none of the bed losses does by default. Both are the land's: neither is charged to the unit as EWR impact, and the natural flow a rule-table site and the WR2012 check read is net of them, like the bed losses. Off by default (0), and a run without them is bit-identical (`network/baseflow.test.ts` › "no base flow runs exactly as before"); the mass balance with both set is an invariant (the water balance and the water account carry `baseflowGainM3` and `baseflowLossM3`; `checkAll` on random networks with them, `testing/fuzz.ts` `addBaseflow`), and the Python cross-check models them (`verify/`, probe `baseflow-loss-and-gain`). **By month (engine 1.116.0, the hydrologist's request 2026-11-08):** the bed losses' share and cap and a unit's base-flow loss and gain can each be set by water-year month (migration 319), each day taking its month's values, so a reach can lose a small share of large wet-season flows up to a high cap and a larger share of low dry-season flows up to a small one, and a unit can lose base flow in the wet months and gain it in the dry; one value in every month is bit-identical to the one value, and the fuzz (`addMonthlyLosses`) and the Python cross-check draw monthly rows. |
| **P2** | Low (Priority users with a fixed restriction %, under a drought restriction rule with a level whose cuts are all 0 %, engine 1.86.0) | `network/simulate.ts` (`usersCut`, `PlanRestriction.cutsDemand`, issue #523 B3; model.md §2.7c, §2.7i) | **A "watch" level whose cuts are all zero restricted every Priority user with a fixed % by its full %.** A user's demand has no part the levels' cuts name, so the % applied on every day the user's level was above 0, whatever that level cut: a level meant only to warn (every part 0 %) cut nothing of the units' demand but every such user's by its %. A judgement call made when building B3. | `network/userRestriction.test.ts` › "a watch level (every cut 0 %) leaves the user’s demand whole; a deeper level that cuts some part of a unit’s demand applies the %" and "at a watch level the curtailment cut takes the user’s whole %"; `run.droughtRestriction.test.ts` › "a rule absent, null or cutting nothing changes no series and no summary" (now with the users' % kept) | **Decided by the operator 2026-10-12 (issue #523).** The % applies only at a level that cuts some part of a unit's demand (a cut above 0 on any part), so a warning level restricts nobody. What changed: `simulate.ts` cuts the users (`usersCut`, and each user's restricted demand) only on such a level, from the plan's `cutsDemand`; the senior reach-loss column follows the same days (`run.ts`); the drought restriction self-check (`verify/checks.ts`) redoes it. The curtailment cap (`curtailment.ts`) reads `restricted_demand` and needs no change: at a watch level the rule took nothing, so the cut takes the user's whole %. The Python cross-check doesn't model drought restrictions (verify/README.md), so it is unchanged. Released with the #523 engine bump. |
| **X1** | Medium (capped scenarios and the Allocations tab for a unit whose dam sends water out of the catchment, engine 1.86.0) | `allocations/compare.ts`, `network/simulate.ts` transfer rounds and `allocationRoom`, `run.ts` `capYears`, `verify/checks.ts` (engine 1.86.0, issue #523 B5; the decision built in engine 1.88.0; model.md §2.6, §2.12, §2.12a) | **A transfer out of the catchment wasn't its source unit's use for the allocations, while the licence impact board counted it as use.** §2.12's modelled use M and the cap's surface use (G − GW) read the unit's supply, so a dam rule's water pumped out of the catchment (`transfer_rule@<id>`, `externalTransferM3`) was in neither: a capped scenario didn't limit it and the comparison didn't show it. The licence impact board (§2.14a) counts it in the existing use, as it counts a demand object piped out. | `run.externalTransfer.test.ts` › "a transfer out of the catchment is its source unit’s surface use (engine-audit.md X1)" (M on a dam on the river, not twice on a dam beside the river, the netting, the cap, the pro-rata share, priorities, bit-identity); `run.invariants.test.ts` › "random networks with external transfers under an allocation cap that binds them"; `e2e/deep.allocations.e2e.test.ts` › "water sent out of the catchment is its source unit’s surface use"; `verify/` probes `transfer-out-of-catchment-cap` and `transfer-out-of-catchment-cap-river` (a river abstraction beside the dam shares only the room the rules out left) and three mutants | **Decided by the operator 2026-10-12 (issue #523), built in engine 1.88.0.** Water pumped out of the catchment counts as its source unit's surface use under its licence, consistent with the licence impact board. **M** (§2.12): on a unit read by the draws it is a dam draw, added to the use and netted with the other draws against groundwater pumped into the dam; on a dam beside the river it was counted at the intake when diverted, so it isn't counted again (it shows in the reported `damDrawM3` only). **The cap** (§2.12a): each source's rules out of the catchment settle into one outside receiver per source whose room, per priority, is the source's surface room at the start of the day less a remote share it asked for and less what its lower priorities sent out, so its rules share that room pro rata in the rounds (§2.6) and the dam water they can't take goes to its other rules; what they sent counts against the year's volume with the unit's own use, and the unit's own sources share what is left. The cap counts it on a dam beside the river too, since the cap reads draws, not the intake take. `allocation_room_surface` stays the room at the start of the day; `checkAllocations`, `checkWorkings` and `checkTransferLimits` read the water sent out from the rules' own series. **Judgement the records didn't cover:** whether the water rides on the unit's licence or a transfer authorisation of its own; built on the licence, which never under-counts use. A run without a rule out of the catchment is bit-identical; one whose sources have no surface cap keeps every series and only its comparison changes. The backend reads the rules with no destination from each run's stored inputs, so a stored 1.86.0–1.87.0 run is compared the same way. |
| **G2** | Low (gauges inside the network with both a gauge and a logger record) | `project.ts` `gaugeCheckKind`; `run.ts` `ewrAgreementSites`, the checks-only series; `plausibility/index.ts` `gaugeChecks` (engine 1.90.0, issue #554; model.md §2.10k) | **Which of a gauge's two records its checks read was a choice, and the readers didn't agree.** A gauge inside the network with both a gauge and a logger record was judged on one by the plausibility checks and could be judged on the other by the EWR test against observed flow, so the two could disagree for reasons of instrument, not model. | `run.checkGauges.test.ts` › "one record per gauge (engine-audit.md G2)" (logger-only outlet, gauge outlet, a calibration site, nothing scored); the invariant `testing/invariants.ts` `checkGaugeRecords` (in `checkAll`), held over 144 mixes of records, kind asked for and site | **Built (engine 1.90.0), provisionally decided 2026-10-23, pending the client's hydrologist:** every reader at a gauge takes the kind the run's calibration statistics score (the calibration site's when it scores one; the kind asked for in Settings when nothing is scored), else the gauge's own gauge record, else its logger. Why, and what changed: § Provisional decision 2026-10-23 below. |
| **FC1** | Medium (seasonal outlooks conditioned on the C3S forecasts; off until the data copy holds a hindcast, and the ESP stands alone) | `outlook/forecast.ts`, `outlook/qm.ts`, `outlook/skill.ts` (engine 1.106.0, issue #620 step 6; model.md §2.15d) | **The forecast-conditioned outlook rests on 1° forecasts, month-scale rescaling and quantile mapping fitted on at most 24 hindcast years.** A 1° cell is about 110 km across, larger than most modelled catchments, so a member's catchment total is a cell average whose rain can differ from the catchment's by more than the map takes out. A member's days are an ESP analogue year's rescaled month by month to its mapped totals, so the forecast's timing within a month never reaches the model, and a month the analogue had (almost) no rain in borrows another year's pattern. Each lead month's empirical map is fitted on the 20–24 hindcast years the record covers, so its tails rest on two or three values and beyond the hindcast's range it extrapolates by a ratio. The skill gate scores season-end storage from this season's state only, over the same few years. | `forecast.test.ts` (the map, the CRPS, the ranking, the zero-month rule, the chances, the gate); `forecast.invariants.test.ts` (a factor-1 member is the ESP member to the bit; members share the history; the chances sum to 1); `verify/` probe `forecast-member-rescaled` | **Built, pending the hydrologist** (with the skill gate and analogue count the issue asks them to sign off): Hazen positions with the observed quantiles held at their ends and multiplicative tails; at least 20 hindcast years per lead month; the nearest analogue by standardised RMS distance; the 1 mm zero-month rule, and no ceiling on a month's factor when no analogue has a pattern to borrow (40 mm on a 0.1 mm month lands on one day); systems weighted equally; the backend passing only forecasts issued on or before the decision date; the forecast leads only with a CRPSS above 0. Off by default: with no hindcast the outlook is the ESP's, to the bit. |
| **CZ1** | Low (projects with more than one ticked calibration location; every project runs Per unit from engine 1.109.0, FM2) | `calibrate/locations.ts`, `calibrate/stepwise.ts`, `uncertainty/ensemble.ts`, `calibrate/auto.ts` (engine 1.106.0, issue #555; locations from 1.110.0, issue #659; model.md §2.10n) | **Two outputs still vary only the headline location's group.** The uncertainty ensemble and automated calibration read and vary the headline location's GR4J parameters (`headlineCalibrationSettings`), while the units in every other location's group ran on that location's own. Every run with another location's group warns that these vary only the headline's parameters. (Each location's statistics are in the run, every location's parameters and fit record in the report and evidence pack, and a per-location run comparison.) | `locations.legacy.test.ts` (settings from before 1.110.0 run and fit as 1.109.0 did, to the bit); `examples.zones.test.ts` (no list, `[]` and unticked rows run and fit bit-identically); `locations.test.ts` (three-gauge recovery, borrowed unit, the headline's readers); `verify/` located networks; `run.zoneStats.test.ts` (each location scored, in or out of sample by its own fit) | **Warned** (every run with another location's group says so); the fix (followups.md § Calibration zones): automated calibration and the ensemble per location. |
| **CZ2** | Low (projects that tick a gauge but not the outlet, borrow a gauge's parameters for a unit (Parameters from), or tick the outlet beside a gauge; engine 1.110.0) | `calibrate/locations.ts` `resolveLocations`, `headlineLocation`, `locationFitPlan`, `normalizeCalibrationLocations`; `calibrate/calibrate.ts` `prepareCalibration` (engine 1.110.0, issue #659; model.md §2.10n) | **Four choices about calibration locations the hydrologist hasn't confirmed.** (1) *The rest rule* `nearest`, a new project's default: a unit with no ticked location downstream takes the nearest ticked location upstream on its river (fewest hops from the first node with one above it, then name, then id); the other choices are `headline` and `default` (`gr4j`). (2) *A borrowed unit moves with its donor's candidate* while the donor is fitted: one parameter set, so the borrowed units take it too; a borrowed unit beside the gauge reaches the gauge's score only through the whole-catchment couplings (natural MAR shares, land cover's low-flow threshold, an EWR charge). (3) *The WR2012 MAR penalty applies at the headline step only.* (4) *The headline auto rule*: the outlet when ticked, else the ticked gauge with the largest land-unit area above it. Nothing here departs from the workbook, which has one parameter set, so the deviation list is untouched. | Spatial proximity along the river is the best-performing donor method in large comparisons (Oudin et al. 2008, *WRR* 44, W03413; Parajka et al. 2013, *HESS* 17, 1783–1795); a borrowed unit moving with the donor reproduces the old site zone's fit to the bit (`locations.legacy.test.ts`), and with no coupling a gauge's fit is identical with or without units borrowing from it (`locations.test.ts`); the headline's group is the one meant to stand for the catchment. | **Pending the hydrologist's confirmation (issue #659 questions 1 and 2):** built provisionally. Settings from before 1.110.0 read `calibrationRest` as `headline` (absent), so nothing existing changes. Confirm, or ask for `default` as the rest rule for new projects, or another headline rule. |
| **CD1** | Medium (future-climate scenarios and an evidence pack's Future yield; off until a scenario holds a `climate.delta` op) | `scenario/climate.ts` (engine 1.107.0, issue #621; model.md §2.17, [scenarios.md § climate.delta](./scenarios.md)) | **A future climate is the historical record scaled by monthly change factors (the delta method), not a new sequence of weather.** The record's order of wet and dry years, how long its droughts last and how variable its rain is from day to day are kept: only each calendar month's mean moves, by one factor for the whole record, so a future with longer droughts or heavier storms at the same monthly mean is not represented (quantile delta mapping on daily values would be; a follow-up). GR4J keeps its historical parameters, calibrated on today's catchment, so a drier catchment's soils and vegetation are assumed to respond as they do now. Evaporation moves by the ratio of Hargreaves–Samani PET, a temperature-only formula used only as a ratio, so a change in humidity, wind or sunshine doesn't reach it. The MAPs move by one rain-weighted annual factor, so a unit whose seasons differ from the catchment rain record's gets a slightly different annual change than its own months give. Factors are clamped to 0.5–1.5. | `climate.test.ts` (the factors, the op, the MAP factor); `climate.invariants.test.ts` (factors of 1 to the bit, every engine invariant under random factors, firm yield not falling as rain rises); `verify/` probes `climate-delta`, `climate-delta-unit-map` | **Built, pending the hydrologist** (with the model list in data-sources.md, which is provisional too): the delta method, the 1985–2014 baseline and the 2036–2065 and 2066–2095 windows, GR4J held at its parameters, Hargreaves ratios for evaporation, the 0.5–1.5 clamp and the MAPs' annual factor. Off by default: a scenario without the op runs as before. |
| **SP1** | Medium (river off-takes split between destinations and sized to what the destinations need) | `network/simulate.ts` (the split group pass), `network/transferSplits.ts` (engine 1.114.0, migration 311; model.md §2.6 *Split between destinations*) | **A split sized to its destinations' need takes for the sum of their needs and still splits by its shares, so a destination can get more than it needs, or than its allocation cap allows, while another is short.** The operator's rule (2026-11-03) is a fixed division: each destination gets its percentage. Each destination's need is the same as for a rule into it (its share of the unit's need pro rata to the capacities into it, capped by its surface room under an allocation cap, Q28), and the rule asks pct × MIN(capacity, Σ need ÷ (1 − l)). On an abundant river a 50/50 split to A needing 1 000 m³/day and B needing none takes 1 000: A gets 500 (500 short) and B's 500 flows on below it; under a cap that leaves B no room the same happens, so the share above B's room is river water B can't use, a fifth of it lost to a 20 % lossy canal. Q28 holds for the rule's total (it never takes more than the destinations' capped needs together), not for each share. A dam rule's split moves each share only as far as its receiver's room. | `run.transferSplits.test.ts` › "splits a rule sized to its destinations’ need by its shares", "…under an allocation cap…" | **Provisional (operator 2026-11-03); Needs hydrologist.** Two other readings, each a change to the group pass in `simulate.ts` and an `ENGINE_VERSION` bump: (i) each share sized to its own destination's need (the split divides the canal's capacity, not the take; nobody gets water it can't use), or (ii) the rule sized to MAX over the destinations of need ÷ share, which meets every need and keeps the split, at the cost of more surplus flowing on. The self-check holds a capped destination's demand-sized deliveries to its room only when no split share feeds it. |
| **AP1** | Medium (projects that choose CCWR A-pan (Hydrological Unit); off by default) | `evaporation/apanUnits.ts`, `prepare.ts`, `run.ts` `buildDemand` and `buildNetworkPlan`, `runoff/simulate.ts` `unitPetMm` (engine 1.117.0; model.md §2.3b) | **Each land unit runs on its own A-pan from the CCWR grid**, in its crop demand, its dam's evaporation and its GR4J PE, where b023 has one A-pan row for the whole catchment. A unit with no row and a dam outside every unit run on the covered units' area-weighted row; the daily A-pan record is not read. | `run.apanUnits.test.ts` › "every land unit given the catchment row runs as that row does…", "the catchment basis … runs on the typed row to the bit…", "a unit with more A-pan makes less runoff…" | **Decided (operator 2026-11-09)**, Decided rules 2026-11-09 below (AU1–AU3). Opt-in: the catchment row stays the default, bit-identical; the client regression suite's deviation list is unchanged, since no stored project chooses it. |
| **RD1** | Medium (evidence packs whose application changes a unit with a dam on the river; engine 1.121.0) | `evidence/riverWorks.ts` `nodeRiverWorks` kind `dam`, `passInflowCovers` (engine 1.121.0, issue #831; [evidence-pack.md § The river abstraction checks](./evidence-pack.md)) | **The evidence pack's check that an application leaves the EWR in the river (`protectsEwr`) judges an applicant's dam on the river on calls the hydrologist hasn't confirmed.** What the dam catches of the upstream flow counts as a take of the application's own unit, with or without demand and even when the unit's abstraction starts after the run, while its share of the unit's own runoff doesn't count; and only a pass-inflow release with no outlet cap keeps the EWR below it, so a fixed release, a hands-off flow or a pass-inflow release through a set outlet doesn't. The check blocks a pack's issue, so these calls decide whether an application with such a dam can be issued. | `riverWorks.test.ts` › "a dam on the river catches its upstream share (issue #831)…", "takes nothing in a run that ends before its abstraction starts (§2.7g)"; the provisional calls are DR1–DR2 in [§ Provisional decision 2026-11-25: an applicant's dam on the river](#provisional-decision-2026-11-25-an-applicants-dam-on-the-river-issue-831-engine-11210) | **Built, provisional, pending the hydrologist** (issue #831). DR1–DR2 record each call and its source. They err on the safe side: a dam the check can't show protected stops the pack's issue, never passes one. Listed here so a validation statement or evidence pack on an application with a dam on the river says so. |
| **PR1** | Low (paired bands on a baseline whose ensemble was stored on an older engine; engine 1.123.0) | `uncertainty/paired.ts` `runPairedEnsemble`, `pairedMembers`, `pairedNeedsRerun` (engine 1.123.0, issue #897; [model.md §2.10e](./model.md) paired bands) | **After an engine release, a paired band re-runs the baseline's kept sets on the new engine but keeps the old engine's choice of which sets to keep.** Both sides of every pair now run on one engine (ER-34), but the members are still the ones the baseline's rule accepted on the engine its ensemble was stored on (`pairedMembers(baseline)`); they are not judged again. Had the new engine scored a set differently against the observed record, it might keep a different set, so the band is over the old engine's acceptance, not the new one's. Judging them again would change a band already cited in an issued pack; refusing the pair would block every application on that baseline after a release. The re-run also needs the baseline run's inputs to load as they were (`409` otherwise). | `ensemble.test.ts` › "a baseline stored on another engine (issue #897)" (the band equals the one on the baseline's own engine; inputs that don't match its stored ensemble are refused) | **Built, provisional, pending the hydrologist** (issue #897): whether a baseline's ensemble should be re-judged, and re-cited, after an engine release. A fresh ensemble on the baseline under the current engine gives a band over that engine's own acceptance. Listed here so a validation statement or evidence pack with a paired band says so. |

## Day loops and kept objects (V2, issue #973)

The rule V2 leaves behind, for anyone writing or changing a summary builder:
**a function that runs a loop over the run's days builds no object that
outlives the call.** The loop goes in a function of its own (named `…Over`),
which returns its sums, as a number or as an object the caller takes apart at
once; the row that is kept is built by the caller, in a frame with no day
loop. `network/unitEwr.ts` `unitEwrOver` is the pattern and carries the
reason. It is an empirical workaround for a V8 fault (V2; identified since
as V8 issue 547819997, fixed in Node 24.23.0, and kept for the browsers and
any Node without that fix): this form failed 0 stressed runs where the other
failed about 30 in 100, and why it holds is inferred. Moving a loop this way changes
no figure when the additions keep their order and operands, so none of the
reshapes below moved `ENGINE_VERSION`.

### What counts as exposed

A place is exposed when all four hold:

1. **A day loop.** A loop, or a loop with the loops around it in the same
   call, that makes about as many passes as the run has days (a `for` over
   `days`, over a window of days, over a daily series, or over months or
   years with the days inside). Loops over nodes, months, levels, donor
   basins, ensemble members or review dates are too short for V8 to enter
   compiled code in the middle of them (on-stack replacement), which V2's
   fault needs. That last step is inferred from V2's narrowing, not measured
   loop by loop.
2. **A float carried out of it.** A local of the function that the loop
   assigns and that can hold a fraction (a sum, a mean, a minimum of flows),
   or a value computed from one after the loop. A count of days, a day index
   and a flag are not: in V2 the integer field was right in every wrong run.
   Sums kept in a typed array or in an array's elements are not locals
   (`network/reliability.ts` `tallyWindow`'s month tallies).
3. **An object built in the same function**, after the loop, with a field
   that takes that value, directly or through an expression.
4. **The object outlives the call**: it is returned, pushed or stored where
   the caller keeps it while the function can run again (the next unit, the
   next month, the next run in the same process). An object the caller
   destructures and drops (every `…Over` helper's) does not count.

`node scripts/engine/day-loop-scan.cjs` lists every function with conditions
2 and 3 in their widest form (any loop, any assigned `let`, any object after
it): 93 places on 2026-12-26 after the second sweep (95 on 2026-12-25 after
the first), the helpers among them. It
cannot judge 1, 2's "float" or 4, so each place was classified by hand from
its loop and its object; the places marked not exposed were not each read
function by function. The scan misses an object built in a day loop's frame
from values the loop did not assign (`landCoverSummary`'s per-class row was
one, found by reading), so the rule above is the thing to keep, not the scan.
No lint test enforces it: a test built on the scan would need about 80
allow-list entries, and one precise enough to need none would have to know
loop lengths and number types that the syntax does not show.

### Reshaped (the kept object is now built in a frame with no day loop)

| Builder | Summary it fills | The day loop is now |
| --- | --- | --- |
| `network/unitEwr.ts` `unitEwrMet` | `summary.unitEwr` | `unitEwrOver` (engine 1.126.1; the one shown to fail) |
| `run.ts` `restrictionSummary`, unit and user rows | `summary.droughtRestriction` | `restrictedCutOver` (2026-12-25) |
| `run.ts` `landCoverSummary` | `summary.landCover` | `coverVolumeOver`, `naturalAndReductionOver` |
| `reserve/dailyMonths.ts` `assessDailyEwrMonths`, month rows | `summary.ewrDailyMonths` | `monthOver` |
| `reserve/assurance.ts` `dailyCompliance` | `summary.ewrCompliance`, the daily figures | `dailyComplianceOver` |
| `reference/wr2012.ts` `wr2012Report` | `summary.wr2012` | `sumOver`, `sumAt` |
| `network/stats.ts` `calibrationStats` | `summary.calibration`, the gauge sites' and zones' statistics, the plausibility checks | `scoredSumsOver`, `logObsSumOver`, `scoredErrorsOver`, `excludedDaysOver`; the water years' days and volumes are summed in typed arrays and their rows built after the loop |
| `forecast.ts` `forecastSummary`, farm rows and the rain | the forecast summary | `farmForecastOver`, `forecastRainOver` |
| `views/yearClasses.ts` `classifyWaterYears`, year totals | the water-year classes | `yearOver` |
| `views/farmProjection.ts` `windowSummary` | the farm view's window figures | `valSumOver` |
| `compare.ts` `sharedDaysChange` | the run comparison's input diff | `sharedDaysOver` |
| `quantileMap.ts` `heavyDayShare` | the heavy-day share of a rain series | `heavyDaysOver` |
| `rain.ts` `chirpsBiasFactors`, the doubtful kept-dry runs | the CHIRPS correction's `doubtfulKeepDry` (the rain preparation of a run) | `keptDryChirpsOver` (2026-12-26, as every row below) |
| `accumulation.ts` `detectAccumulations` | the accumulation candidates | `chirpsSumOver`; the candidate's row is built by `outageCandidate` or `windowCandidate`, which have no loop |
| `accumulation.ts` `rainAccumulations` | the accumulation windows' recorded rain | `listedReadingsOver`, `detectedReadingsOver` |
| `quality.ts` `zeroRainRuns` | the zero runs of a rain record | `zeroRunOver`; the run's row is built by `zeroRunRow`, which has no loop |
| `checkPeriods.ts` `checkPeriods` | a negative or outlier period's lowest and highest value | `minOver`, `maxOver` |
| `flowGapFill.ts` `fitDonor`, `fillFlowGaps` | the donor fit; the fill summary's clamp | `donorSumsOver`, `clampOver` |
| `plausibility/signatures.ts` `recessionHoldout` | the recession hold-out's skills and errors | `holdoutErrorsOver` |
| `calibrate/objective.ts` `fitScores`, `fdcSignatures` | a fit's volume error and duration-curve biases | `pairSumsOver`, `fdcLowOver` |
| `recession/analysis.ts` `fitLinear`, `fitRecession` | the ETS window's slope and R²; the fitted recession law | `linearSumsOver`, `residualsOver`; `recessionSumsOver` |
| `uncertainty/ensemble.ts` `memberMetrics` | an ensemble member's natural and outflow MAR | `flowSumsOver` |
| `outlook/outlook.ts` `outlookMember` | a member's demand and supply, by farm and in total | `nodeSeasonOver` |
| `verify/verify.ts` `row` | the water balance's rows (`summary.waterBalance`, every run) | `tallyOver`, whose tallies `row` takes apart at once |
| `views/farmProjection.ts` `farmProjection`, month rows | the farm view's twelve months | `monthSumsOver` |
| `allocations/compare.ts` `compareAllocations`, year rows | `summary.allocations`: each source's modelled use, dam draw and dam losses a water year, and the means over them | `yearUseOver` (2026-12-26, third sweep, as the three rows below) |
| `allocations/mode.ts` `fullAllocationFactors`, year rows | a full allocation's factor, demand and registered volume a water year (`summary.allocations` `scaled`) | `demandOver`; the factor is filled with `Float64Array.fill`, so the function has no day loop left |
| `allocations/mode.ts` `scaleDemandToAllocation`, `planAllocations` | the plan's `scaled` entry and a farm's re-planned demand objects, kept by the plan (arrays and the snapshot's `before` factor; no sum of the loop's, so exposed by the rule, not by the four conditions) | `scaleOver`; `abstractionDemandOver`, `totalOver` |
| `run.ts` `capYears` | `summary.allocations`: `capReached` and `limitBound`, a capped source's rows a water year | `capYearOver`, once a water year; `capYears` builds the rows and no longer loops over days |
| `allocations/limitBoundReplay.ts` `replayLimitBound` (test support) | the replay of a cap run's `limitBound` that `allocations/mode.test.ts` and `fuzz/capRunsOut.test.ts` read | `replayOver`, which counts each rule's days into a typed array; `boundRows` builds the rows from the counts (2026-12-26, after the third sweep) |

Each is the same additions in the same order on the same operands.
Checked on Node 24.15.0: the two stress catchments' whole outputs are the
same to the bit before and after the reshapes (`unit-ewr-jit.child.ts`, the
engine before the sweep built beside the one after it), and each reshaped
file's own unit tests pass. Those two inputs reach `unitEwr`,
`droughtRestriction`, `landCover`, the EWR compliance and daily-month
summaries; neither has an observed flow record, a WR2012 reference or a
forecast, so `calibrationStats`, `wr2012Report` and `forecastSummary` rested
on their unit tests and on reading the change until 2026-12-26, when a third
stress catchment was added for them (below).

The second sweep (2026-12-26, the rows from `rain.ts` down) was checked the
same way and more widely, again on Node 24.15.0: the engine before it and
the engine after it, loaded side by side, gave the same float bits for every
number in 142 cases, about 15.5 million numbers. The cases: whole runs with
their self-checks (`runModel`), `verifyRun`, `memberMetrics` and every farm's
`farmProjection` on three variants of the invented catchment and on random
networks of seeds 1 to 40 (`testing/fuzz.ts` `randomInput`); `outlookMember`
on three seasons of the invented catchment; and each of the other reshaped
functions called directly on invented rain and flow records of 3 400 to
5 400 days, with zero runs, blank stretches before a reading, negative and
outlier values, gaps and a donor record (`zeroRainRuns`, `checkPeriods`,
`chirpsBiasFactors` in four modes with kept-dry periods,
`rainAccumulations`, `detectAccumulations`, `fitDonor`, `fillFlowGaps`,
`fitScores`, `fdcSignatures`, `recessionPoints` with `fitRecession` by all
three methods, `recessionHoldout`). A probe confirmed the cases reach the
moved code (doubtful kept-dry runs, windows of five statuses, donor
fills, hold-out skills, month rows). The comparison was a one-off script,
not a committed test (a run's own output is pinned by one since the third
sweep, below). Each reshaped file's own unit tests pass. These
reshapes are judged by the four conditions above, not by the stricter rule:
`chirpsBiasFactors`, `fillFlowGaps`, `outlookMember` and `farmProjection`
still hold other loops over days in the frame that builds what they return,
but those loops now assign only counts, day indices, flags or typed-array
elements (condition 2).

The third sweep (2026-12-26, the rows from `allocations/compare.ts` down)
took the last listed places, and `capYears`, which built its rows inside its
day loop (its floats were array reads, not sums, so the scan's conditions did
not list it; the rule did). It was checked by a committed test,
`packages/engine/src/outputBits.test.ts`: the float bits of every number
`runModel` returns (the series together, each summary field apart) on the
invented catchment compared, capped with a borehole, capped and resumed on
1 October and inside a water year, and under a full allocation, on the
capped network of `fixtures/limit-bound-summing-noise.input.json` and on ten
seeded random networks (caps that are reached, a full allocation, dam rules
that send water out of the catchment), against hashes written from the
engine before the sweep (`packages/engine/fixtures/output-bits.pins.json`).
Every hash was the same after it, on Node 24.24.0, linux/x64. Summing a
year's days in the other direction in `demandOver` and `yearUseOver`, as a
probe, failed 11 of its 17 runs, each naming `summary.allocations`. A review
of the sweep found that those 17 runs did not enter every moved loop: no
resumed run was under a full allocation (the pinned first year), and none
was shown to have a full allocation with demand objects and no demand factor
(`totalOver`), a water year with no licence in force, a forecast tail
(`demandOver` with a seed), a take at a river intake (`yearUseOver`'s
at-intake branch) or a resume that uses `factorBefore`'s figure. Three more
runs of one invented catchment enter all of them, and each asserts on its
own output that it did; their hashes were written by running the test file
on the engine at `1ebc313ba`, the commit before the sweep, and the swept
code gives the same hashes (20 of 20 runs, Node 24.24.0, linux/x64). The
direction probe, repeated later that day on `demandOver` and
`yearUseOver`'s modelled use, failed all three. The test
runs in `pnpm test` (about 2 s), on linux/x64 only (elsewhere the last bits
differ, issue #553), and its pins are regenerated only with an
`ENGINE_VERSION` bump (the head of the file says how).

The same file pins the reshaped builders a run does not call, or calls only
on inputs those runs do not hold (2026-12-26, hashes in
`packages/engine/fixtures/output-bits.builders.pins.json`): `zeroRainRuns`,
`checkPeriods`, `chirpsBiasFactors` with a kept-dry winter that CHIRPS
contradicts, `detectAccumulations`, `rainAccumulations`, `fitDonor` with
`fillFlowGaps`, `fitScores` with `fdcSignatures`, `recessionPoints` and
`fitRecession` by all three methods with `recessionHoldout`,
`memberMetrics`, `outlookMember` on three analogue seasons, `farmProjection`
for each farm, the forecast summary (`runForecastChecked`) and
`replayLimitBound` on two capped inputs. They run on invented rain and flow
records of twelve years and on the invented catchment, each result hashed
field by field, and each case first asserts on its result that the moved
loop ran (a doubted kept-dry run, windows and an outage with CHIRPS summed
over them, 30 days filled from the donor, held-out days scored, a season of
demand, twelve months with figures). Their hashes were written by running
the test file on `origin/main` at `d847c9b87`, the engine before the second
sweep, and the swept code gives the same hashes (14 of 14 cases, 82 fields,
Node 24.24.0, linux/x64), so that sweep no longer rests on its one-off
comparison for these builders.

Later the same day the first sweep's `classifyWaterYears`,
`sharedDaysChange` and `heavyDayShare` got a case each, and three cases got
fields that show rounding (below): 17 cases, 97 fields, hashes written on
`origin/main` at `d847c9b87` again, and the same on this code. The loops of
those three, of the forecast summary and of the farm view's `windowSummary`
had already moved at `d847c9b87`, so the file was also run on `d6b71ea83`,
the engine before the first sweep: every hash of the 15 cases it can run is
the same (`replayLimitBound`, two cases, did not exist there; its hashes
were written before its one move). So every pinned builder is compared with
the code before its loops moved.

**Do the pins see a changed order of additions?** Each sum of the moved
loops was reversed on its own, in a scratch copy, and the builder cases run
(2026-12-26, Node 24.24.0, linux/x64; a value that is not a sum was moved by
one bit instead):

| Case | Reversed, and the pin fails | Cannot show it, and why |
|---|---|---|
| `classifyWaterYears` | the year's sum | |
| `sharedDaysChange` | both totals | |
| `heavyDayShare` | the total, the heavy days' total | |
| `zeroRainRuns` | the usual rain of a run's days | |
| `checkPeriods` | the usual rain again; the lowest and highest day, by one bit | those two are not sums (the case's own check of the value fails, before the hash) |
| `chirpsBiasFactors` | the kept-dry days' CHIRPS, without the month factors (field added: with them the sum came out the same bits) | |
| `detectAccumulations` | the run's CHIRPS | |
| `rainAccumulations` | the run's CHIRPS, a listed window's readings | a detected window's readings: its other days are blank or 0, so it adds one value |
| `fitDonor`, `fillFlowGaps` | both sums; the ceiling, by one bit | |
| `fitScores`, `fdcSignatures` | both flow sums, both low-flow log sums | |
| `recessionPoints`, `fitRecession`, `recessionHoldout` | each float sum of the line, the residuals, the law and the hold-out (fields added on a scattered flow: on the smooth one the residuals were lost in R² = 1 − a hair, and one hold-out sum came out the same bits) | Σx and Σx² of the line (whole numbers), the decay rate (only sets a whole number of days) |
| `memberMetrics` | none | its two sums feed means rounded to six significant figures, like every other volume and rate it returns, and the rest are day counts: the last bits never leave the function |
| `outlookMember` | demand and supply, by season and by month | |
| `farmProjection` | a month's demand and supply, `windowSummary`'s sum | |
| forecast summary | a farm's demand and supply, the tail's rain (field added with fractions: whole millimetres add up exactly) | |
| `replayLimitBound`, both inputs | the year's use, added newest first at each day (on the capped catchment the case's own drift check fails, before the hash) | the day counts did not move |

So a change of order in `memberMetrics` passes its pin, and changes nothing
it returns beyond a rounding tie; its pin guards the rounded figures. The
probe is not committed (it edits the engine's source); for the builders that
only add up the days handed to them, a committed test gives them the same
days backwards and requires the last bits to move.

### Exposed by the criterion and not reshaped yet

None that a run, a page or a report calls: the thirteen places listed on
2026-12-25 and `capYears` are in the table above. Issue #973 stays open for
what V2 leaves unknown (arm64, the Lambdas' Node patch), not for a listed
place. The last place with the shape, test support that only two tests call
(`allocations/limitBoundReplay.ts` `replayLimitBound`, which carried a
largest drift, a float, out of its day loop into the row it returned and
built its water-year rows inside that loop), was reshaped on 2026-12-26 (the
table's last row): its two inputs' results were pinned to the bit first, and
the reshaped code gives the same hashes. The scan still lists 93 places
after it (`replayOver`, a helper, took `replayLimitBound`'s place, as the new
helpers of each sweep took the places of the frames they emptied).

### On the scan's list and not exposed

- **The helpers themselves** (`unitEwrOver`, `restrictedCutOver`, the
  `…Over` functions above, `network/reliability.ts` `tallyWindow` and
  `ewrOver`, `verify/checks.ts` `unitEwrTally`, `assuranceTally` and
  `accountEwrTally`): the caller reads the object's fields and drops it
  (condition 4).
- **Integers only** (condition 2): the first and last day or a count in
  `evaporation/apanDaily.ts`, `evaporation/et0Daily.ts`, `forecastTail.ts`,
  `network/ewrAgreement.ts`, `network/damLevel.ts`, `network/dam.ts`,
  `network/restriction.ts`, `reserve/riverMeasures.ts`,
  `reserve/dailyMonths.ts` (the longest run of months), `run.ts`
  `forecastRainDays`, `runoff/satelliteRain.ts`, `runoff/stationPairing.ts`
  (its sums are array elements), `rainSourcePeriods.ts` (water years),
  `prepare.ts`, `runoff/stationRecord.ts`, `evidence/bundle.ts`,
  `views/farmProjection.ts` (the last spill's day and the transfers' flag).
- **Not a number** (condition 2): the captured state in
  `network/simulate.ts` and `runoff/simulate.ts`, the typed array in
  `calibrate/dayFlags.ts`, the lists, flags and strings in `doublemass.ts`,
  `stationFormat.ts`, `calibrate/dds.ts`, `calibrate/stepwise.ts`,
  `outlook/climate.ts` (the lag search), `outlook/triggers.ts` (two of its
  three places), `plausibility/lowFlow.ts`, `uncertainty/ensemble.ts`
  `runEnsemble`.
- **Short loops** (condition 1): over nodes, units, crops or farms
  (`run.ts` `gaugeSites` and the crop demand, `legacy/flowShares.ts`,
  `runoff/stationForcing.ts`, `scenario/cumulative.ts`,
  `outlook/triggers.ts` `reviewStorageHistory`, `evidence/report.ts`),
  months (`reference/wr2012.ts`'s low-flow months,
  `reserve/assurance.ts` `monthCarryAt` and the month rows' callback, at
  most 31 days a call), donor basins and samples (`calibrate/prior.ts`,
  `drought/stats.ts`, `outlook/climate.ts`), ensemble members
  (`uncertainty/ensemble.ts`, `uncertainty/paired.ts`) and accumulation
  windows (`accumulation.ts` `applyAccumulations`).
- **The float is an argument, not a field** (condition 3):
  `calibrate/bootstrap.ts` `scoreBenchmarks`.
- **Test helpers**: `testing/fuzz.ts`, `testing/forecastInvariants.ts`.

### The stress that covers it

`backend/src/model/unit-ewr-jit.perf.test.ts` (opt-in, `pnpm
test:backend:perf`, alone) runs three invented catchments under
`--stress-compaction`, half the children with `--single-threaded-gc`, and
requires every run's whole output to be the unstressed run's to the bit, so
every float of every summary is compared; a difference names the parts of
the summary it is in. The second catchment has a drought restriction on both
farms, two Priority users with a fixed restriction %, land cover and a
Reserve rule table. The third (2026-12-26) is the first with an observed
flow record at the outlet, a WR2012 reference and 400 days of forecast rain,
run as a forecast run (`runForecastChecked`), so `calibrationStats`,
`wr2012Report` and `forecastSummary` are stressed too: `summary.calibration`,
`summary.wr2012` and `summary.forecast` are in the output compared. On
2026-12-25 (Node 24.15.0, linux/x64) the first two catchments passed, 240
stressed runs each, twice. On 2026-12-26, after the second sweep (same Node), all
three passed once, 240 stressed runs each.

What that stress does and does not show. Only `unitEwrMet`'s old form has
ever failed under it: with the unit EWR loop back in its callback
(`d6b71ea83^`), 102 of 360 runs of the first catchment and 105 of 360 of
the second were wrong under `--stress-compaction --single-threaded-gc`,
every one in `summary.unitEwr` alone. The old shape of
`restrictionSummary`'s callbacks (`e6aee0cb3^`) did not fail on the second
catchment: 0 of 360, the same day, the same flags. Nor did the other
builders' old shapes (the engine just before the sweep: 0 of 360). So the
reshapes other than `unitEwrOver` are a precaution taken on the shape, not
fixes of a failure that was seen, and the stress passing says the new forms
do not fail on these inputs, not that the old ones would have. The second
sweep's old shapes (2026-12-26) were not run under the stress at all.

## Workbook quirks (model.md §3): decisions

| # | Decision in 0.4.0 |
| --- | --- |
| Q1 upstream "above dam" % drives the below-dam split | **Fixed (engine 0.9.0, client decision 2026-09).** The percentage is the share of upstream inflow that enters the dam, as the label, the `[Models]` sheet and the Pitman/WRSM farm-dam convention have it; the workbook's formula was backwards. No rename needed: `pct_upstream_to_dam` now means what it says. The UI calls it "Upstream inflow to dam". **Import (2026-10-02):** the fix left a workbook's values unconverted, so every dam of the client catchment (100 % in b023, off-channel: nothing from upstream entered it) imported as a dam on the river catching all of the upstream inflow, against the client's catchment, whose dams are off the river. Both importers now store 1 − the value, which keeps what the workbook ran; a fixed workbook carries `zFarmSpec_UpstrInflowIntoDam` and imports as entered (model.md §3 Q1). Projects imported before then need re-importing. A dam on the river takes no River to dam (engine 1.68.0). |
| Q2 transfer reads spill | Not mirrored (already). |
| Q3 transfer order / spill at the receiver | **Decided (persona recommendation, 2026-09-24; provisionally decided 2026-10-01 from the published practice, pending the client's hydrologist, issue #90) — engine 0.16.0**, see N4: capped at the receiver's room; transfers before irrigation. |
| Q4 | Doc only. |
| Q5 irrigation may empty the dam | **Decided (persona recommendation, 2026-09-24; provisionally decided 2026-10-01 from the published practice, pending the client's hydrologist, issue #90; which dams keep a reserve is client data) — engine 0.16.0.** `node.damMinPct` is the dam's minimum operating level (dead storage): `G = MIN(MAX(avail − cap·damMinPct, 0), D)` with `avail = Q[t−1] + Pd − E − Sp + M + O + K + J` (D and the dam terms from N1 and N2), and a transfer keeps `cap × MAX(rule minStoragePct, damMinPct)` in its source. Migration 006 reset every stored value to 0 (the importer had filled it with the workbook's transfer minimum, which each rule already carries), so no existing result changes; the importer writes 0 and notes the workbook value. The editor flags a dam with a 0 floor as a hint ("irrigation may empty this dam"), not an error. Tests: `run.test.ts` › "irrigation stops at the minimum operating level", "keeps the source dam's minimum operating level"; `checkWorkings` checks the G formula and `checkTransferLimits` the reserve. |
| Q6 threshold on the demand offset | Defensible: small rains are mostly intercepted ([Dastane 1974]). The larger issue, no carry-over, is N3: decided on a persona recommendation (engine 0.14.0, soil-water store), pending the hydrologist. The threshold still applies before the store. |
| Q7 Pitman fallback | **Removed (P1, engine 0.10.0).** Natural flow comes only from the runoff model. Days without rain data are still warned about (W2). |
| Q8 hi/lo over listed farms | Sound (the shares are normalised); W3 caught area drift. Moot from engine 1.105.0: the Hi/Lo method is retired (FM1, issue #616). |
| Q9, Q10 | Settings; no engine change. |
| Q11 equitable target ignores the network | **Decided (simulated CMA-assessor recommendation, 2026-09-24; confirmed by the client's hydrologist 2026-10-10, issue #507 item 4) — engine 0.17.0, labels only.** The equitable fraction is labelled *Equitable share of supply (fairness benchmark)*, the target *Equitable share volume*, the reduce/gain column *Above (−) / below (+) equitable share* (no word "gain" anywhere); the curtailment table in the UI and the summary CSV end with the fixed footnote `EQUITABLE_SHARE_FOOTNOTE` ("… Not an allocation or licence condition."). No computation changes. Under the NWA, sharing in a shortage runs through authorisations (s43; Schedule 3 item 6 restrictions, gazetted as % of authorised use per sector), and model demand is gameable (raising crop factors or areas raises a farm's share), so a benchmark must not read as an allocation. **Future work:** a network-aware allocation based on authorised volumes (licence or WARMS), with Schedule 3 item 6 restrictions as % cuts of them and feasibility checked by re-running the network, as a new, separately labelled table. Tests: frontend `curtailment.test.ts` (no verdict says "gain"), backend `run-tables.test.ts` › "Q11: …". |
| Q12 label | UI wording only; the engine field is `fractionOfDemandLeft`. |
| Q13 EWR cut on a farm with no demand | **Decided (simulated CMA-assessor recommendation, 2026-09-24; confirmed by the client's hydrologist 2026-10-10, issue #507 item 4) — engine 0.17.0.** A licence condition must be something the user can comply with, so the farm's EWR charge (Q17) splits by channel: irrigation part `A·c/(c + MAX(o, 0))` (c = G − T consumptive irrigation, o = e − c storage gain and net export) and a *store less / pass inflow* part. Only the irrigation part is a supply cut, `ΔG = R_irr / (1 − β(1 − e))` (consumptive use = G(1 − β(1 − e)), N1), so a farm with no demand gets a supply cut of 0 and its charge reads as a release / bypass condition. Curtailment S = N − ΔG, U = `MAX(M − ΔG, 0)`, `fractionOfDemandLeft` in 0–1, and `ewrCutBeyondShareM3Day = MAX(ΔG − M, 0)` flags "EWR cut exceeds this farm's equitable share". "Demand left %" shows "no demand" (H = 0), "—" below `DEMAND_PCT_FLOOR_M3_DAY` = 1 m³/day, else a whole % with "<1%" / ">99%" at the ends; the CSV keeps the unrounded value plus `demand_pct_note`. Tests: `curtailment.test.ts` › "Q13: …", `run.test.ts` › "charges a short outlet …" (a damless farm with no irrigation: all storage), frontend `curtailment.test.ts` › "demand left % (Q13)", `run-tables.test.ts` › "Q13: …"; `checkReportTotals` asserts the identities on every run. |
| Q14 K_tot from rounded averages | **Fixed (R1).** |
| Q15 l/s truncated | **Fixed (R1).** |
| Q16 | Workbook-only. |
| Q17 incremental shortfalls don't add up | **Decided (simulated CMA-assessor recommendation, 2026-09-24; confirmed by the client's hydrologist 2026-10-10, issue #507 item 4) — engine 0.17.0.** Both options, combined: the EWR is assessed at **EWR sites** (the outlet and every gauge), and each site's shortfall `D = MAX(Z − U, 0)` is charged to the farms upstream of it **pro rata to their net impact** `e = H + I + J_int − U` (`J_int`: only transfers with both ends upstream of the site, so an export is charged to its source and an import credited). Charged `D* = MIN(D, Σ e⁺)`, natural `N = D − D*`, farm share `A = D*·e⁺/Σe⁺`; a farm under several sites carries the largest share and records the binding site. Each charge splits into an irrigation part `A·c/(c + MAX(e − c, 0))` (c = G − T) and a storage / pass-inflow part; the supply cut is `A_irr / (1 − β(1 − e))` (model.md §2.7b). New series `ewr_charge`, `ewr_charge_irrigation` (farms), `ewr_charged`, `ewr_natural` (sites); curtailment R, FarmSummary EWR means and the farm EWR grids use the charge; `CurtailmentSummary.ewrSites` is the per-site table. AB stays as the diagnostic **reach shortfall**. The G1 gauge fix stands. Tests: `network/attribution.test.ts` (hand cases and random-tree invariants: Σ A + N = D, 0 ≤ A ≤ e⁺, nothing outside a site's catchment or on a met day, max over sites, order-free), `run.test.ts` › "charges a short outlet …", the confluence case, `checkEwrAttribution` in every saved run's self-checks and the fuzz soak; on the client catchment "Q17: every EWR site splits exactly …". Engine 0.21.0 judges the same EWR sites monthly against a Reserve rule table when one is entered (model.md §2.9c, hydrologist Q6); the charge follows the daily pragmatic EWR by default; from engine 1.3.0 it can follow the rule table's requirement instead (`settings.ewrChargeSource`), and which it should follow is finding A4. |
| Q18 several transfers from one dam | Overdraw fixed earlier (engine 0.3.1: rules served in list order from what is left, engine review F1). **Decided (persona recommendation, 2026-09-24; provisionally decided 2026-10-01 from the published practice, pending the client's hydrologist, issue #90) — engine 0.16.0:** `transfer.priority`, lower first; equal priorities share the dam pro rata to their limits (N4). |

## Verified sound (no change)

- **Units:** mm × km² × 1000 = m³; m³/s × 86 400; l/s = m³/day ÷ 86.4;
  crop mm × m² ÷ 1000 = m³.
- **Calendar:** water-year index `(m + 2) % 12`; UTC epoch days. February =
  28.25 days is *correct* for long-term-mean monthly A-pan (a mean February has
  28.25 days), and in leap years it keeps the same daily rate.
- **Farm balance closure:** inflow + opening storage = outflow + consumptive use
  + closing storage, at every node on every day, now in exact arithmetic. The
  fuzz invariants check it; this session ran `FUZZ_CASES=5000`. Transfers net to
  zero; supply stays within 0 and demand; storage stays within 0 and capacity;
  spill occurs only at capacity.
- **Routing:** same-day routing upstream-first through a tree. With no travel
  time this suits daily steps on catchments of a few hundred km² (travel time
  under a day). Channel transmission losses are off by default; from engine
  1.75.0 a reach can lose a share of its flow, up to a daily cap, into the bed
  (model.md §2.6b, issue #444). The lost water leaves the catchment (no
  return as baseflow). From 1.76.0 a Reserve rule table's natural flow, the
  WR2012 check and the calibration's MAR penalty are read net of the natural
  bed losses, so a rule-table site below a losing reach doesn't fall short
  with no development; the pragmatic EWR is a fixed flow at the outlet,
  passed down whole, so it still can, and the run warns whenever bed losses
  are on.
- **Explicit scheme:** transfers use yesterday's storage and are settled
  before any farm, so the result doesn't depend on the order farms are
  processed in.
- **Season switch (fSorW2)** (legacy model, removed in engine 1.0.0): an empirical wetting-up rule. Once a big storm has
  wet the catchment, it responds as in winter until the next summer month.
  Defensible as antecedent-moisture switching; its thresholds are calibration
  parameters.
- **Master recession curve and max(response, base)** (legacy model, removed
  in engine 1.0.0): flow recedes by its
  position on one curve, and rain adds a pulse at a shifted index. This is a
  recognised empirical approach ([Tallaksen 1995]). H1 is about the base-flow
  *reset*, not the curve.
- **Fragmentation:** up to engine 1.104.x the area and hi/lo shares assumed
  uniform runoff per km² (area), or per MAP zone (hi/lo, the Pitman split),
  and the EWR was split by the same share. From engine 1.105.0 (FM1, issues
  #615 and #616) every unit's one share is its natural MAR share, so the
  flow, the EWR and a site's requirement follow the natural runoff of the
  land that feeds it. From engine 1.109.0 (FM2, issue #658) the flow
  generation method Fragmentation is retired: each unit makes its own runoff.
- **Calibration statistics:** NSE ([Nash & Sutcliffe 1970]), PBIAS, RMSE, KGE
  with population σ ([Gupta et al. 2009]), the KGE benchmark −0.41
  ([Knoben et al. 2019]), log-NSE with ε = ō/100 ([Pushpalatha et al. 2012]),
  and the Moriasi thresholds ([Moriasi et al. 2007]; note that the 2015 update
  suggests NSE > 0.50 and |PBIAS| < 15 % as "satisfactory" for daily/monthly
  flow; the app no longer shows rating words, calibration research CR-6).
  Blank observations are skipped, and a constant observation series
  gives null.
- **EWR compliance grid:** the daily count is the right definition of "% days
  not met". The workbook macro's running-total count is kept only for the
  regression. It is still a count against the pragmatic EWR; compliance with
  a Reserve determination's assurance rules is judged by month, and is a
  separate, optional report (engine 0.21.0, [model.md §2.9c](./model.md#29c-ewr-compliance-by-the-reserves-assurance-rules-engine--0210-hydrologist-q6)).
  It adds to the workbook rather than departing from it: no workbook column
  changes, and with no rule table (every imported project) the run is as
  before.
- **Division guards (engine review F6):** flat curve segment, amplitude 0,
  receded base 0: kept until the legacy model was removed (engine 1.0.0).
- **Curtailment formulas:** a correct equitable (proportional) share of the
  water actually supplied. The policy questions are Q11 and Q13; the EWR
  column changed with Q17 (engine 0.17.0).

## Effect on results

The client catchment can't be run in this environment (the `data/` fixtures are client
data). On the three invented example catchments, comparing engine 0.3.1 (which
reproduced the workbook exactly) with 0.4.0:

| | Kleinberg | Droëvlei | Sandspruit |
| --- | --- | --- | --- |
| Mean natural flow | +0.001 % | +0.005 % | +0.000 % |
| Mean simulated outflow | +0.001 % | +0.001 % | +0.001 % |
| Farm supply fractions | ±0.0002 | ±0.0002 | unchanged |
| EWR days not met | 767 → 768 | unchanged | unchanged |
| Largest single-day change | 1 481 m³/day (a spill shifting by a day) | 771 m³/day | 11 958 m³/day at the confluence gauge's shortfall (G1) |
| Largest mean change | small deficits (3–5 %, < 0.2 m³/day) | 0.1 % | confluence gauge shortfall −8 % and the farm below it (G1) |

E1 shows up as a day-1 difference only. None of the
examples trips a new warning.

**B1 (engine 0.7.0).** The example catchments have no CHIRPS series, so their
results don't change. On a catchment with CHIRPS fallback days, every
fallback day is corrected, and results change only on those days and the
water years that hold them. (Results measured on the client catchment are
not recorded here: the repo is public.) **H1, N1, N2 and N3 are the findings that could
move results materially.** H1 is closed: engine 1.0.0 removed the legacy
model (issue #16), so every run is GR4J; N3 (engine 0.14.0) and N1 and N2 (engine 0.16.0)
are implemented on a persona recommendation the hydrologist still has to
confirm, see below. Q17 and Q13 (engine 0.17.0) change every farm's EWR
charge and curtailment figures, but no flow or storage.

**F1 (forecast mode, WP-2.12).** No engine result moves: `runModel` is
unchanged. What moves is what the backend saves: an ordinary run of a
project with a forecast series past its record now stops at the record (it
used to run on through the forecast, which the summaries then covered). Of
the examples only Sandspruit has one (10 days); its seeded run now ends on
31 Dec 2024 instead of 10 Jan 2025, and its farm view was already cut there.

**D1 (default run window, engine 0.45.0).** Nothing moves where the rain
already fills its span: all three examples give the same run, bit for
bit, as their window written out (`examples.invariants.test.ts`), with no
new warning. A workbook whose rain starts well after its flow record,
extracted before its importer set `simulationStart`, now runs from its first
rain, and warns about the flow days it leaves out.

**C2 (quality flags, engine 1.22.0).** No run result column moves: the
flags change automatic calibration and, where a record has flagged days, the
recession diagnostics in the plausibility checks. With no gauged range
entered, fits change only on records with suspect days (outliers or flat
stretches). Measured on the three example catchments (2026-09-28): none has
a suspect or flagged day (Kleinberg 4 912, Droëvlei 5 281, Sandspruit 3 512
days all scored), so their fits are unchanged. A project whose parameters came from an earlier
fit keeps them until it is refitted.

**C3, C4 (engine 1.62.0).** No flow, storage or EWR series moves. C3
changes fits only on records with zero flow held for the flat-line cap (90
days by default) or longer: those days are now scored, so such a fit can
move, and the run's `observed_flow_quality` column marks them in range
instead of suspect. The
three example catchments have no suspect day (C2, above), so their fits are
unchanged. C4 changes only the validation columns of the Fit panel's
benchmark table; the fit, its scores and its parameters are the same.

**C3, B2 (engine 1.81.0, issue #507 items 2 and 3).** C3 moves no run
series but `observed_flow_quality`: with no river-stops months (every
project until they are set) a zero-flow stretch longer than 30 days is
suspect again, so a fit on such a record leaves those days out by default
and can move; one of 30 days or fewer is scored as in 1.62.0 – 1.80.0. B2
moves rain used in flagged zero-rain runs on the days CHIRPS reads 2 mm or
less: they stay 0 mm instead of taking corrected CHIRPS, so natural flow,
demand and everything downstream can fall slightly in and after those runs.
The CHIRPS factors don't move (every flagged-run day stays out of their fit).
Measured on the three example catchments (2026-10-10): none has a zero-flow
stretch longer than 30 days, so C3 changes no fit. Droëvlei and Sandspruit
have no flagged zero-rain run, so B2 changes nothing there. Kleinberg's
flagged run (2019-06-01 to 2019-08-15, 76 days) now fills 47 days and keeps
29 dry where CHIRPS reads 2 mm or less, so its rain used, natural flow and
GR4J fit move (the committed example file was regenerated, `pnpm
gen:example`). The client
catchment: to be measured on a rerun, with CR-13's recession segments (more
dry days can add segments) and the zero-flow days the fit now leaves out
until `zeroFlowMonths` is set to Feb–Apr.

**C3 (engine 1.84.0, issue #523 A1).** Moves no run series but
`observed_flow_quality`, and only on a project with river-stops months set:
a zero stretch that overlaps them and runs at most 30 days beyond them on
each side, suspect in 1.81.0 – 1.83.x, is now trusted and scored, so a fit
on such a record can move (more dry days scored, and possibly more
recession segments). A project with no months set is unchanged, and so is a
stretch wholly inside or wholly outside the months. The three example
catchments set no months, so nothing moves there; the client catchment
regression suite (run on a fresh extract, 2026-10-11) is unchanged, since it
compares run series, not the calibration flags.

**B4 (engine 1.84.0, issue #523 A2).** Moves rain used on and around
accumulation windows, and so natural flow, the fit and every downstream
result there. Only blank days, and the days of a zero run §2.4c flags and
sets aside (provisional), make an accumulation's run now; up to 1.83.0 days
of 0 counted too. So a ≥ 20 mm reading after zeros §2.4c trusts, spread up to
1.83.0, now stays on its day (more quick flow that day, less on the days
before), and one after a flagged zero run of more than 7 days, which 1.83.0
spread over the run's last 92 days, is now set aside and CHIRPS fills its
day like the run's. Measured on the three example catchments (2026-10-11):
Droëvlei and Sandspruit have no window before or after. Kleinberg's
built-in accumulation was three weeks entered as 0 then the total (one
window under 1.83.0, 2017-06-03 to 2017-06-26, and none under the 1.84.0
rule, its reading then staying on its day); the example now writes it as an
unread gauge does, 6 blank days then the total, so it shows a 7-day window
spread by CHIRPS (2017-06-20 to 2017-06-26), and its rain, natural flow and
stored GR4J fit were regenerated (`pnpm gen:example`). Its flagged zero run
(2019) ends in no large reading, so the flagged-run rule changes nothing
there. The client catchment
(a fresh extract, 2026-10-11): 26 spread windows under 1.83.0 → none.
25 followed zeros §2.4c trusts, so their readings now stay on their day; 1
ended a flagged zero run, and the outage rule now sets that reading aside
(readings set aside 0 → 1), where the first 1.84.0 build kept it whole
beside the run's CHIRPS fill. The regression suite
replays with accumulations as recorded, so no compared column moves; its
"B4:" test pins those counts.

**N6 (transfer reserves, engine 1.36.0).** Nothing moves where a dam's
transfer rules of one priority all keep the same reserve (a rule with no
rate that month no longer counts): the three examples (Kleinberg's two rules
from one dam run at different priorities; Sandspruit's two share one
reserve) give every series to the bit as under 1.35.0, and the client catchment
has one rule. A dam with two or more rules of one priority at different
reserves (counting one active that month at rate 0) keeps more water: its
higher-reserve rules move less, down to the water above their own reserve,
and the lower-reserve rules may take more of what is below it.

**N6 for river off-takes (engine 1.69.0).** River off-takes (model.md
§2.6a) shared the flow at a source the pre-N6 way until 1.69.0: the rules of
one priority were scaled to the flow above the *lowest* keep among them
(priority requirement, hands-off flow, EWR when asked), while each rule's own
keep capped only its own volume. So a sibling with a lower keep, even one
taking 1 m³/day, let the others take the river below their hands-off flow:
two rules keeping 900 m³/day took 100 m³ together on 1 000 m³ alone, but
200 m³ (leaving 799 m³) beside a 1 m³/day rule without one. They now share
in bands at their keeps exactly as N6's dam rules do at their reserves
(found by the engine end-to-end tests, `src/e2e/network.regressions.e2e.test.ts`; erratum ER-14). Where a
source's rules keep the same flow the split is the old one to the bit, and
the examples have no river off-take, so they are unchanged. `checkTransferLimits` (its off-take part)
gained N6's invariant: the rules of one priority keeping at least a rule's
keep k take together at most `MAX(0, U₀ − taken by lower priorities − k)`.
The same release adds that off-take water arriving at a unit is summed in
rule-id order (model.md §6, the ordering rule).

**Proportional rationing, release rooms and off-take keeps (engine 1.70.0,
issue #90 Q25–Q27).** Method decisions, not errata. (1) Rules of one
priority, river off-takes and dam rules alike, ask `MIN(capacity, need)`
and share band by band in proportion to it, never first capped at the free
flow or water above their keep (model.md §2.6a, "proportional rationing");
dam rules do it in rounds: the sources ration first, each receiver's room
is shared by what the sources gave, and room a short source couldn't fill
is offered again to the rules whose sources still have water, while a
receiver fills (model.md §2.6). It changes results only on days a source is
short for its rules of one priority, or a receiver's room binds; a licence
split into several rules then gets the same total, and no receiver's room is
left unused while a source with water above a rule's reserve could fill
it. The run warns about off-takes that
may be one licence entered more than once at full size. (2) A room into a
dam with a fixed release (a dam rule's and a top-up off-take's) counts
`MIN(amount, outlet)` in full: the dam takes more and ends fuller, never
above capacity. (3) An off-take's keep gains its source's pass-inflow
release target. The examples, run against the engine before this change
(origin/main, 2026-10-03): Droevlei and Kleinberg give every series to the
bit; Sandspruit's two dam rules of one priority from Grootdraai share a
short dam differently on a few days (about 1 230 m³ over the 5 489-day
record moves from the rule into Uitkyk to the one into Lemoenkraal; Uitkyk's
supply is 804 m³ lower on 6 days, Lemoenkraal's 862 m³ higher on 3, under
0.01 % of either). The client catchment has one dam rule
and no river off-take with a release. `checkTransferLimits` holds each
off-take to the new keep and each receiver to the new room.
Records: § Provisional decisions 2026-10-03 below; model.md §2.6, §2.6a.

## Regression suite: deviation list

`packages/engine/src/run.test.ts` compares with the workbook column by
column, under a rule that names the finding. (`flow.test.ts`, which compared
the legacy model's [Flow data] columns, went with the model in engine 1.0.0.)
Since engine 1.0.0 the network is fed the workbook's own natural flow; the
end-to-end comparison of natural flow from rain is retired (below).

- **exact:** catchment EWR (and, until engine 1.0.0, the season flag and
  rain used, in `flow.test.ts`).
- **per-day bound from the dropped ROUND steps (R1):** demand (0.55 + cropped
  m² × 0.005 / 1000 / 28), runoff and EWR share (0.5; both match b023 only
  because the suite feeds the workbook's natural flow without the units'
  runoff, so the unit shares fall back to the area shares, b023's Area
  method, which every client extract uses; the suite asserts that fallback
  and that each farm's share is the extract's `farmShares`; a run from rain
  departs from both by FM1 and FM2, which therefore add no column here; checked
  green against the current extract, 2026-10-28), cumulative EWR (0.5 per
  farm at or above the node), and, until engine 1.0.0, rain-added flow (INT:
  0 ≤ Δ < 1).
- **whole-run mean within 1 % + 1 m³/day (R1 through the state):** supplied,
  deficit, inflow, transfer, storage, spill, outflow, farm shortfalls, and the
  catchment outflow and EWR-not-met series.
- **Retired in engine 1.0.0 (issue #16): natural flow end to end**, water-year
  volume within 2 % + days × (rounding floor + 1) (E1, R1). It needed the
  legacy model. Its last run, on engine 0.45.0 (2026-09-26), passed: with the
  CHIRPS correction off every water year was within that bound, and with it
  on only the B1 years differed. `run.test.ts` keeps the record, and an
  end-to-end GR4J smoke test on the client catchment takes its place (it
  runs, scores its calibration record and passes every self-check; GR4J isn't expected to
  match the workbook day by day).
- **G1:** a confluence gauge's shortfall, and the AB of a farm directly below
  one, are checked against the new definition instead.
- **B1 (engine ≥ 0.7.0):** on the days CHIRPS stands in for blank catchment
  rain, the engine bias-corrects it and the workbook doesn't.
  - *Demand* keeps its R1 per-day bound on every other day and is not
    compared on those days (its effective-rain offset uses the corrected
    rain).
  - *Natural flow end to end* was compared with the correction **off**
    (`chirpsBiasCorrection: 'none'`, the workbook's rain used), where every
    water year had to stay within the E1/R1 bound; with it on, only water
    years that hold fallback days could leave it (retired in engine 1.0.0,
    above).
  - A separate test checks that, with the correction on, CHIRPS changes on
    exactly the fallback days, by exactly the month's factor, and that
    catchment rain doesn't change.
  - The mean columns fed by demand (supplied, deficit, inflow, storage,
    spill, outflow, shortfalls) stay within their R1 bound with it on.
  - Until engine 1.0.0, `flow.test.ts` fed `computeNaturalFlow` the
    workbook's own rain columns, so B1 (applied in `prepareRun`) didn't reach
    it and rain used stayed exact there.
- **P1 (engine ≥ 0.10.0):** no Pitman fallback, so natural flow (AB) would also
  differ on any day the workbook took its Pitman column. A workbook with an
  empty Pitman column has no affected column; one with Pitman values would
  need those days listed here.
- **N3 (engine ≥ 0.14.0):** effective rain carries over through a soil-water
  store (default 25 mm), which the workbook doesn't have, so demand and
  everything fed by it (supplied, deficit, storage, spill, outflow, the EWR
  shortfalls, curtailment) differ on the days after rain. The suite replays
  the workbook with `effectiveRainStoreMm: 0`, which is bit for bit the
  workbook's rule, so every rule above still applies unchanged. A separate
  test runs the default store on the client catchment: demand is identical
  on every day the store starts empty, never higher on any other day, lower
  on some, and every self-check passes.
- **B2 (engine ≥ 0.15.0):** flagged zero-rain runs in the catchment rain are
  treated as missing, so corrected CHIRPS fills them, while the workbook runs
  them dry. Rain used, natural flow, demand and everything downstream differ
  in and after those runs. The suite replays with `zeroRainRuns.mode:
  'asRecorded'`, the workbook's rule, so every rule above still applies. A
  separate test runs the default on the client catchment. It checks that exactly
  the flagged runs' days CHIRPS reads more than 2 mm on (or has no reading
  on) are set aside, engine ≥ 1.81.0, and that catchment rain changes on no
  other day. It also checks that CHIRPS covers every set-aside day and that
  every self-check passes.
- **B4 (engine ≥ 0.20.0):** a multi-day accumulation's recorded total is
  spread over the days it covers, while the workbook keeps it on the reading
  day. Rain used, natural flow, demand and everything downstream differ in
  and after those windows. The suite replays with
  `zeroRainRuns.accumulationMode: 'asRecorded'`, the workbook's rule, so every
  rule above still applies. The windows are also left out of the CHIRPS
  factor fit, in either mode, which moves the factors and so CHIRPS on the
  fallback days, which the B1 rule already exempts. The B2 test runs the
  zero-run default with accumulations as recorded; a separate B4 test runs
  both defaults on the client catchment. It checks that each window wholly
  inside the run adds up to its recorded total, that no window day is also
  filled as a zero run, that catchment rain changes on no other day, and that
  every self-check passes. Engine ≥ 1.84.0 it also pins the client's window
  and set-aside counts and checks no ≥ 20 mm reading straight after a
  flagged zero run is kept whole.
- **B1 / B2 fit (engine ≥ 0.18.0):** the CHIRPS factors leave a flagged zero
  run out day by day instead of its whole water year, keep kept-dry days in,
  and leave a doubted keep-dry's year out (model.md §2.4b). That moves the
  factors, so CHIRPS changes on the fallback days, which the B1 rule already
  exempts; no other column moves, so the deviation list is unchanged.
- **Q5 (engine ≥ 0.16.0):** the replay sets every `damMinPct` to 0, as
  migration 006 does (the workbook's column is the transfer minimum), so no
  column differs.
- **N1 (engine ≥ 0.16.0):** the workbook's return flow % r runs as
  efficiency 1 − r with every loss returning (migration 006). Workbook F is
  compared with `crop_requirement` (the daily R1 bound). The network columns
  N1 moves (supplied, deficit, inflow_upstream, transfer, dam_storage, spill,
  outflow, ewr_shortfall, ewr_shortfall_incremental, and the catchment
  outflow and EWR-not-met) are compared against a second run, the **N1
  replay** (issue #68): each farm with e < 1 gets a demand factor of e, so it
  abstracts e·F ÷ e = F, the workbook's demand, and returns β(1 − e)·G = r·G
  with β = 1, the workbook's return. Its supplied, return flow and everything
  downstream are then the workbook's again (the "N1 replay" test checks D = F
  and T = r·G per farm and fails on an N1 farm with β ≠ 1). Up to #68 these
  columns were skipped on every N1 farm and everything below one, which on
  the client catchment was most of the network; what is still skipped is N4
  (below).
- **N2 (engine ≥ 0.16.0):** the replay gives every dam an area of 0 m² and no
  seepage, which is the workbook's dam bit for bit, so no column is listed
  for it. A separate test runs the estimated areas on the client catchment:
  every self-check passes, the dams evaporate, W6 counts them and the total
  dam storage is lower.
- **N4 / Q18 (engine ≥ 0.16.0):** a transfer is capped at the destination's
  room, and rules run by priority. The replay runs the workbook's rules at
  priority 0. Where the room binds (on the client catchment the destination
  is near full on almost every day the engine moves less), the workbook pours
  into a full dam that spills, and the engine leaves the water in the source,
  which spills it there instead. No input sets a transfer's volume, so the
  replay can't undo it: on both ends of every enabled rule, and below only
  one end, the N1 columns are skipped (`n4Ends`, `n4OneEnd`); below the node
  where the ends' flows join (`n4Joined`), outflow and inflow_upstream are
  still compared (the volume is the same, mean rule) and only the columns
  that depend on the day (supplied, deficit, transfer, dam_storage, spill and
  the two EWR shortfalls; the catchment's EWR-not-met) are skipped. From
  0.19.0 the room also counts the destination dam's rain, evaporation and
  seepage; the replay's dams have none (N2 above), so nothing changes.
  N6 (engine 1.36.0, each rule only above its own reserve) changes nothing
  here: the client catchment has one transfer rule, and a dam's rules at one
  reserve run to the bit as before.
- **Q17 (engine ≥ 0.17.0):** the farm's EWR charge at the EWR sites replaces
  AB as what drives curtailment, and the workbook has no charge. AB itself
  (`ewr_shortfall_incremental`, now the diagnostic reach shortfall) is still
  compared under the rules above. Not compared with the workbook, because the
  workbook has no equivalent: the engine's own curtailment R, S, T, U and V,
  `FarmSummary.avgEwrShortfallM3Day` / `daysEwrNotMet`, and the farm grids of
  `ewrCompliance`. The `[Shortfalls]` replay below feeds the workbook's AB in
  as the charge (all of it irrigation, supply per consumptive use k = 1), which
  is the old attribution, so the sheet's formulas are still checked. A
  separate test runs the attribution on the client catchment: every site
  splits exactly into charged + natural and every self-check, including
  `checkEwrAttribution`, passes.
- **Q13 (engine ≥ 0.17.0):** the volume left U is `MAX(M − ΔG, 0)` and S is
  `N − ΔG`. With the replay's AB fed in as an all-irrigation charge and k = 1,
  ΔG = −R, so S is still the sheet's `N + R`; U and V differ only where the
  sheet's `M + R` is negative (the engine shows 0 and flags the cut beyond
  the equitable share), and the replay checks `MAX(M + R, 0)` there.
- `[Shortfalls]` and the EWR pivot are fed the workbook's own daily columns, so
  they test `curtailment.ts` and `ewr.ts` in isolation. The saved window's H,
  I, R are within the sheet's `ROUND` (±0.5), and the whole run is replayed
  against the unrounded formulas.

The suite was run locally against stand-in fixtures that engine 0.3.1
generated on the example catchments (Kleinberg and Droëvlei pass in full;
Sandspruit is fully supplied over its whole run, so it fails only the
client-catchment-specific "the whole run has deficits" check). **To confirm on
the client catchment**, re-extract (`scripts/wbt-import/README.md`) and run
`pnpm test:engine`. A failure message prints the actual difference against
the bound.

## Provisional decisions 2026-10-01: network, supply, crops and dams

Issue #90 put the network, supply, crop and dam questions to the client's
hydrologist. They are answered here **provisionally**, on 2026-10-01, from
published South African practice (DWS and the National Water Act, WR90 /
WR2012, the WRC reports, the ARC/SABI Irrigation Design Manual and Norms,
FAO-56) and the peer-reviewed literature, so the app can be run on defensible
defaults. **None of them is the client's hydrologist's sign-off**: each is
"provisional decision 2026-10-01, to be confirmed by the client's
hydrologist", the findings above keep their "pending" status (so they stay on
the known-limitations list a validation statement and a sign-off print), and
any answer that differs becomes a new engine version. The default was to keep
what is built where the evidence supports it; behaviour changed only where it
clearly points elsewhere (engine 1.63.0, rows marked *code*). Items that need
the client's own data keep the safe default and the app says so (a run
warning, an import warning, a form hint or an evidence-pack gate).

| Item | Decision | Why (source) | What changed |
| --- | --- | --- | --- |
| Supply order at a dam | Kept: release, then boreholes into the dam, then irrigation; primary and emergency dam-target boreholes only on a day the dam is drawn for demand (1.8.0). | A release is a licence condition that binds before any take (NWA s21(b)/(c) licence conditions); pumping into an idle dam takes the room winter inflow needs and spills it. | Docs only (model.md §2.7d). |
| Groundwater pumped into a dam | Kept: netted out of the farm's surface use per water year in the allocation comparison. | WARMS registers the s21(a) groundwater take and the s21(b) storage as separate uses, so the pumped water is already counted once. | Docs only (model.md §2.12). |
| Transfers | Kept: capped at the receiving dam's room (with a fixed release, 1.29.0; in full, MIN(amount, outlet), from 1.70.0), settled before irrigation. | A dam can't hold more than its room; a transfer spilling on arrival is a river release under another name. How the schemes run is client data. | Docs only (model.md §2.6, §3 Q3). |
| Min dam % | Kept as the minimum operating level for irrigation and transfers. | DWS dam data (DW789) give a minimum operating level per dam; one level for every draw is the operating rule. Which dams keep a reserve is client data. | Needs client data; default 0 %, and the node form says "Irrigation may empty this dam" (model.md §2.7a item 2, §3 Q5). |
| Several transfers from one dam | Kept: by priority, then pro rata to their limits (from 1.70.0 the daily limit alone, proportional rationing, issue #90 Q25). | Priority classes with proportional sharing inside a class match how DWS rations a shortage (an equal percentage cut per user category, [SAnews 2016](https://www.sanews.gov.za/node/32131)), and the result doesn't depend on list order. That the WRYM/WRPM system models allocate this way is often said, but no primary source has been found for it (2026-10-03). | Docs only (model.md §2.6, §3 Q18). |
| Other water users | The NWA reading is adopted as the target: exempt only the basic-human-needs share. Until it can be applied, a priority user stays uncurtailed with its charge shown, never moved onto farms. | Only the Reserve (basic human needs and the ecological Reserve, NWA s16–18) has priority over all use; every lawful use can be restricted (Schedule 3 item 6). The basic-needs share needs each priority user's population. | Needs client data (population per priority user); docs (model.md §2.7c). |
| General Authorisation volume | Kept: min(property ha × the GN 538 Table 2 rate, 40 000 m³/a), with the any-12-months check; the rate an input. | GN 538 of 2016 (Gazette 40243) §4.1.1 and definition 5, as built. The quaternary schedule is a scan that can't be verified row by row. | Needs client data (each property's rate); the run warns while unknown (model.md §2.7d). |
| River pump (WP-3.8) | Kept: draws only on the flow below the dam, leaves the priority requirement and a pass-inflow target, doesn't protect the EWR by default; a run-of-river farm takes a transfer before the river. | The roadmap's rule; EWR protection is Q15's. | Docs only (model.md §2.7e). |
| Q15 River pump and the EWR | Required for licensing, off for exploring: a licence application's own new or changed river take must keep the EWR or a hands-off flow or its evidence pack isn't issued; the baseline's existing users are current use. | NWA s18: a licence decision must give effect to the Reserve; DWS licences set hands-off flows. The calibration record was measured under current use, which didn't keep it. | Built already (`evidence-10`, PR #321); docs (model.md §2.7e, §2.7h). |
| Q16 Pump capacity | Required for licensing evidence, not to save a model: every run without one warns, and a pack isn't issued on an uncapped river pump. | A b023 import has no capacities, so requiring one to save would block the import; a licence can't rest on an unlimited pump. | Built already (`evidence-10`); needs client data (capacities). |
| Q17 One efficiency per farm per year | Kept. | The blend is weighted by each crop's yearly requirement, so the year's total stays close; a month is off by at most the ratio of the extreme efficiencies (12.5 % for drip 0.90 against sprinkler 0.80, SABI Norms 2021). Trigger for a per-month efficiency: seasons on systems more than 0.15 apart. | Docs only (model.md §2.3 item 6). |
| Q18 Near-empty pools | Until 2026-10-12 the importers flagged a dam taking less than all the upstream inflow that holds under 100 m³ (a day of one hectare's peak irrigation) or under 1 % of a day's diversion as a "probable placeholder pool". **Answered 2026-10-11 (issue #90 Q18):** a pool's capacity is user defined and even a small pool stays in the model, so both importers now give only a neutral note of its capacity ("a small pool of … m³, imported as entered", issue #523 C3). | A pool's capacity is the modeller's to set; the importer doesn't second-guess it. | *Code* (both importers, `small-pool`, an info note). |
| Q19 Upstream-to-dam % | Can't be decided without the client: each farm's value is theirs. The import now keeps what the workbook ran (b023 100 % → 0 %, an off-channel dam; Q1), and the operator confirmed the client catchment's dams are all off the river (2026-10-02); a dam on the river is set to 100 % by hand. | A dam-less farm with a routing share already warns on every run (engine 1.60.0); a dam on the river with River to dam entered warns that it isn't used (engine 1.68.0). | Needs client data for each dam's position; the defaults follow the workbook. |
| Run-of-river units | Can't be decided without the client. | The importers flag the probable ones and can import them as run of river; every uncapped run-of-river pump warns, and a pack isn't issued on one. | Needs client data; docs only. |
| Municipal demand defaults | Kept: loss 0 % (a monthly AADD or metered volume already includes losses; losses apply to per-unit sizing), return 50 %. | No SA standard return share was found (Red Book: outdoor use 0–60 % of demand, only indoor use returns). | Needs client data (treatment works inflow records); docs (model.md §2.7f). |
| Q9 Crop factors | The recommendation is adopted: the ARC/SABI winter-rainfall A-pan tables for the client catchment, the workbook's set kept for comparison at Kp 0.75. | SABI's design crop factors are South Africa's published A-pan values (f = kp × kc, eq. 4.7); an FAO-56 Kc needs ET₀ = Kp × A-pan, which the workbook doesn't apply (FAO-56 Table 5). The stone-fruit, onion and pecan questions fall away with the SABI set. | A project data choice, no engine change: applied through the Load crop factors dialog; docs (model.md §2.3). Open and the client's: whether the workbook's A-pan row is S-pan. |
| Part months and vegetable stages | Kept: a part month keeps its printed factor; vegetables average the Table 4.15 stage factors by day. | SABI multiplies each month's design factor by that month's A-pan (eq. 4.7), and the harvest-month values are already the low late-season ones (wheat, 15 Sept: 0.40 against August's 0.65); the stage rule is FAO-56's crop curve averaged by day. | Docs only (model.md §2.3 item 8). |
| N1 Efficiency and return flow | Kept: abstraction = requirement ÷ e. The return flow is a share r of the water supplied (engine 1.71.0; before, a share β of the losses). | SABI's design factors give the net requirement and SABI designs the gross by the system's efficiency, so the factors don't already hold the losses. r (0.10 for a new farm, all of drip's losses) is the client's hydrologist's definition (2026-10-03); it is per farm. | Engine 1.71.0, migration 197 (model.md §2.3 item 5, §2.7). |
| N3 Soil-water store | Kept at 25 mm. | FAO-56 RAW = p × TAW over 0.3–0.6 m roots in sandy loam to loam (Tables 19 and 22) spans about 10–45 mm. | Needs client data (soils and root depths) to refine; docs (model.md §2.3 item 4). |
| Dam evaporation preset | Kept: flat 0.75 × A-pan by default, no preset on the client project yet; WR90 lake factors with Taljaard's (2023) conversion once the A-pan row is confirmed. | 0.75 is the top of the published 0.6–0.8 range (Linsley et al.; Kohler et al. via USGS), the cautious side for licensing; Taljaard found the WR90 lake factors still accurate. A conversion on an S-pan row would convert it twice. | Docs only (model.md §2.7a item 4). |
| N2 Lake factor, unknown area, depth reference | Lake factor 0.75 kept; **the unknown-area estimate changed** from capacity ÷ 3 m to A = 7.2 · C^0.77 m²; the area exponent stays 0.7. | The "Mantel & Hughes 2023" 3 m reference could never be found. Maaren & Moolman's (1985) SA farm-dam relation (via Sawunyama 2013, IAHS 362 p. 59) makes small dams shallower (1.2 m at 10 000 m³, 2.0 m at 100 000 m³), which the constant depth missed, understating their evaporation by 35–61 %. WR2012's 0.6 exponent is an all-reservoir average; a V-shaped valley gives 2/3 and small-reservoir fits 0.65–0.85. | *Code*, engine 1.63.0 (`estimatedDamAreaM2`; a stored run's audit keeps its engine's estimate). |
| Dam area exponent above 1 | Narrowed: a save takes 0 < b ≤ 1. | An area–stage power law V ∝ h^m gives b = (m − 1)/m < 1; b > 1 is no basin. | *Code*, engine 1.63.0: the API, the node form and scenario ops refuse b > 1; an older stored node runs, with a warning. |
| Sediment and dates (S1) | Kept: linear, both ways from the survey; run back only to the in-service date; dead storage, the survey volumes and the triggers scale; the full-supply area kept. | SA practice gives sediment as a yearly yield (Rooseboom; Msadala et al. 2010, WRC); a trap-efficiency decline (Brune 1953) needs inflow and yield data the model lacks, and linear errs towards more loss. Sediment spreads through a basin, so filling dead storage first would overstate the yield. | *Code* (warning only): the 1.25 × warning asks for the in-service date when it is missing; needs client data (rate, survey). |
| Firm yield | Kept: leaves out the dam's boreholes. | A dam's firm yield is a surface-water figure; boreholes are a separate resource with their own registration and GN 538 limit. | Docs only (model.md §2.13). |
| An enlarged dam | Kept: resized along its own area–volume relation; a surveyed curve on the scenario wins when there is one. | The same basin filled to another level. | Docs only (model.md §2.13). |
| WP-1.34 Borehole depletion | The method kept (lagged linear reservoir, d and k; unmet depletion carried as a deficit). | Glover/Hunt need T, S, distance and streambed leakance, rarely known for SA farm boreholes; the two parameters span the same behaviour. The values and whether the boreholes pumped while the calibration record was measured are the client's. | Needs client data; docs (model.md §2.7d). |
| WP-1.35 Land-cover split | Kept: the low-flow share on each day's flow up to the Q75 natural flow, the other share above. | Scott & Smith (1997) give separate reductions to total and low flows, and Q75 is the usual SA low-flow index (the paper's own definition wasn't re-read). Covers and areas are the client's. | Needs client data; land cover stays off; docs (model.md §2.5a). |

## Provisional decisions 2026-10-03: allocation caps (issue #393)

Two questions the engine end-to-end tests raised (#90 Q24 and Q28), and
the two edge cases building them showed (the year a licence starts or ends
in, and a full allocation's year with no licence), answered by the operator
and the coordinator on 2026-10-03 as **provisional** decisions, to be confirmed
by the client's hydrologist, and built in engine 1.70.0 (model.md §2.12a,
§2.6a). Any other answer is a new engine version.

| Item | Decision | Why (source) | What changed |
| --- | --- | --- | --- |
| Q24 Cap mode before a licence starts | A day on which none of a unit's allocations of a source is in force isn't capped for that source, as a unit with no allocation of it isn't, and its use doesn't count against the water year's budget, which stays prorated to the licences' days; one run warning names the units, sources and days. | An existing lawful use may continue until a licence replaces it, and Schedule 1 use and general authorisations need none (National Water Act 36 of 1998, ss 32(1)(a), 34(1)), so use before a licence's start date isn't necessarily unlawful; the model can't tell which it was. A licence's volume binds only while it is in force. A unit known not to abstract before its licence is modelled with its abstraction date (model.md §2.7g). | *Code*, engine 1.70.0: before, a year with none in force had a budget of 0, and in a licence's first or last year the prorated share was spent from 1 October, the use outside its dates counted. Settles L2's day-level half (below). |
| Q24 for a full allocation | A water year with no allocation of either source in force on the days it is scaled on keeps the unit's modelled demand (factor 1, as for a unit with no allocation), in the same warning. | The same reasons as the cap's. | *Code*, engine 1.70.0: before, such a year was scaled to 0. Open: a year a licence starts or ends inside is still scaled as a whole, the days outside its dates included (model.md §2.12a). |
| Q28 Off-takes into a capped unit | A demand-sized off-take into a capped unit sizes to MIN(its demand, its surface room at the start of the day); a top-up's dam room stays uncapped (filling a dam is not use). | System models supply a curtailed user its curtailed requirement (WRPM's allocation algorithm passes the curtailed demand to the network simulation: DWAF 2006, *The Integrated Vaal River System, Pilot Study*, Appendix C), and this model already sizes an off-take to the drought-restricted demand (model.md §2.7i). Sizing to the full demand took river water the unit couldn't use and lost a share of it to the canal. | *Code*, engine 1.70.0. |

## Provisional decisions 2026-10-03: off-takes and transfers (issue #90 Q25–Q27)

Decided by the operator on 2026-10-03 from the engine end-to-end tests'
open questions (issue #393), **provisional, to be confirmed by the client's
hydrologist**; built in engine 1.70.0 (model.md §2.6a).

| Item | Decision | Why (source) | What changed |
| --- | --- | --- | --- |
| Q25 Several rules of one priority | **Changed: proportional rationing**, for river off-takes and dam rules alike. Each rule asks `MIN(capacity, need)` and the rules share band by band at their keeps in proportion to it, never first capped at the free flow or water above their keep. A run warns about two or more off-takes with one source, one destination and one priority that run in a common month: they may be one licence entered more than once at full size. | Before, a rule's ask was held to the free flow first, so a licence split into several rules got a larger share of a short river or dam than as one rule (on 200 m³, 300 + 100: 133.3 as one rule, 150 split). Proportional rationing is the equal-percentage cut DWS applies (15 % urban and 20 % irrigation on the Vaal, [SAnews 2016](https://www.sanews.gov.za/node/32131)), makes a split irrelevant and is order-free. Dam rules ration at their sources first and share a receiver's room by what the sources gave, offering room a short source couldn't fill again (rounds), so no room is wasted on a dry source. A licence entered twice at full size still takes double, which no sharing rule can tell from two licences. A demand-sized off-take's share of a unit's need is still fixed before the day, so a dry off-take source's share isn't made up (sources run in network order). | *Code*, engine 1.70.0 (`network/simulate.ts`, `splitLicenceWarnings`); docs (model.md §2.6, §2.6a). |
| Q26 A room into a dam with a fixed release | A top-up off-take's room and a dam rule's room count the release in full, `MIN(amount, outlet)` (a dam rule's counted only a floor from 1.29.0); the dam's own inflow that day stays out. | The water moved in arrives before the release, so either the release is all of it (the dam ends ≤ capacity) or it is cut to the water above dead storage (the dam ends at dead storage ≤ capacity, damMinPct being 0–1): never overfilled. The floor left a dam near its dead storage below full. The inflow is known only once the network runs, after the off-takes are sized. | *Code*, engine 1.70.0. |
| Q27 An off-take's keep and a pass-inflow release | The keep includes the source dam's pass-inflow release target (its amount, or the EWR at the source without amounts), as the unit's river pump and river abstractions keep it. The unit's own hands-off flow is still not kept by off-takes. | A pass-inflow release exists to keep that flow below the dam wall, and the off-take's intake is on that reach; taking it would turn the release into canal water. The hands-off flow is a condition on the unit's own abstraction. | *Code*, engine 1.70.0; `checkTransferLimits`. |

## Provisional decisions 2026-11-03: transfers split between destinations and a formula by month (engine 1.114.0)

The operator's ask of 2026-11-03: a transfer's capacity may be a formula in
some months and a maximum in others, and what it delivers may be split
between up to five hydrological units by percentage. Built in engine
1.114.0 (migration 311, model.md §2.6 *Split between destinations*, §2.6a
*A maximum or a formula by month*). Not a departure from the workbook: b023's
InOut formulas are hand-written and can split a draw any way, and it has no
diversion curve; the regression suite's deviation list is unchanged, since no
stored rule is split or has a curve by month. **Provisional, to be confirmed
by the client's hydrologist.**

| ID | Decision | Why (source) | What changed |
| --- | --- | --- | --- |
| **SD1** | A demand-sized split takes for the sum of its destinations' needs and splits by its shares (limitation **SP1** above, with the other readings). | The operator's rule: each destination gets its percentage, as a division box gives it. | `network/simulate.ts` group pass; `checkOfftakes` exempts split shares from the per-destination cap bound. |
| **SD2** | The order of operations is diverted → conveyance losses → split; seepage back is unchanged. | A canal loses water along its main reach before the division box; the shares are of what reaches it. Losing a share of every piece is the same as losing it from the whole. | Each piece keeps the rule's `lossPct` and `lossReturnPct`. |
| **SD3** | A dam rule's split moves each share only as far as its receiver's room; what a full dam can't take stays in the source dam. | A dam rule never moves water a receiver has no room for (§2.6 N4): keeping the shares strictly would overfill a dam or hold back the other destinations' water. | Pieces of a dam rule are rules of their own at the receivers' rooms. |
| **SD4** | A formula needs the river as its source (the save refuses one from the dam); in a formula month the month's rate stays the canal's capacity; the unit of x and its basis are one for the whole rule. | A formula is a share of the river's flow (§2.6a), and the 1.113.0 decision kept the canal's capacity as the rule's own rate. One unit for every month keeps a month's a and b comparable with the next's. | `modelRuleIssues` `trDamFormula`; `diversionMonthsProblem`. |

## Decided rules 2026-11-09: each unit's own A-pan (engine 1.117.0)

The operator's answers of 2026-11-09 for Model settings → Demand → **A-pan
from** → **CCWR A-pan (Hydrological Unit)** (model.md §2.3b, finding **AP1**).

| ID | Decision | Why (source) | What changed |
| --- | --- | --- | --- |
| **AU1** | A dam evaporates at its own unit's A-pan; a dam outside every unit at the covered units' area-weighted mean. | The operator's rule: open water loses what the ground around it does. | `run.ts` `buildNetworkPlan` gives a covered unit's dam its own `lakeEvapMmDay`. |
| **AU2** | A daily A-pan record is ignored while the per-unit source is chosen, with a run warning. | One station's daily pan can't be split into units' grid means without a rule the operator hasn't given; the monthly grid means are the choice. | `prepare.ts` drops `evap_apan_mm` from the run's series. |
| **AU3** | A unit the grid covers under 90 % (no stored row) runs on the covered units' area-weighted mean, with a run warning and a line in Run readiness. | Never filled from another grid or the typed row: the mean of what the grid does describe. | `apanUnits.ts` `resolveApanUnits`, `unitsWithoutGridApan`; Runs tab. |

## Decided rule 2026-10-10: a dam beside the river is compared at the intake (issue #507 item 1, #513)

Raised by the review of provisional answers (issue #507): the client's farm
dams sit beside the river (`pctUpstreamToDam = 0`, confirmed 2026-10-02) and
fill from River to dam or a top-up off-take, while the allocation comparison
counted only draws from the dam, so a farm could read inside its licence
while taking more from the river. Engines 1.79.0–1.81.0 counted, provisionally,
the diverted water's share of the dam's evaporation and lost seepage on top
of the draws (`diverted_loss`, PR #509), also under a cap. **The client's
hydrologist answered on 2026-10-10 that the licences state the volume taken
at the river intake and the volume of the dam** (an s21(a) take at the intake
plus an s21(b) storage), which supersedes that. **Decided rule**, built in
engine 1.82.0 (issue #513; model.md §2.12, §2.12a). The spill netting is
asked on issue #90 (R5-2) and built as recommended; a different answer is a
new engine version.

| Item | Decision | Why (source) | What changed |
| --- | --- | --- | --- |
| A dam beside the river: the take at the intake | For a farm whose dam is beside the river (a dam, not run of river, River to dam or a top-up off-take into it, and none of the upstream inflow into the dam, `pctUpstreamToDam = 0`), the comparison's surface use is the take at the river intake: River to dam *O* + the top-up off-take water into the dam + river water used directly (the river pump, off-take water used, the unit's river abstractions) + water a dam on the river gave it (a dam rule's transfer, a remote share), less the same day's spill, at most that day's diversion (`intake_take`). Draws from the dam aren't counted again; the comparison reports them beside the take (`damDrawM3`). Compared with the licensed intake volume (s21(a)); the dam's capacity stays compared with the licensed dam volume (s21(b)). Dams on the river keep the draws rule. | The hydrologist, 2026-10-10: licences state the volume at the intake and the dam's volume. Spill: in practice a farmer doesn't divert into a full dam, so diverted water that spills back the same day isn't a take (issue #90 R5-2, recommended). Runoff from the unit's own land into the dam isn't a river take (the storage comparison covers the dam). Water from a dam beside the river was counted at its intake, so a unit it reaches nets it against its dam draw like groundwater pumped into the dam (`received_at_intake`), and a unit that gets water from a dam on the river counts it (no one else does). A dam that takes any of the upstream inflow is on the river: the river flows through it. | *Code*, engine 1.82.0 (`allocations/intake.ts`, `allocations/compare.ts`; run series `intake_take`, `received_at_intake`). `diverted_loss` and the diverted-share tracking are gone from the engine. |
| No change to the water balance, no cap | The take is the comparison's input only: every other series of a run is bit-identical to engine 1.81.0's in compare-only and full-allocation runs (checked on 400 random networks). A scenario's `cap` limits the draws as before 1.79.0 (G − GW); it neither counts the take nor the diverted loss. | The operator's principle (issue #507): licence data never drives the baseline, and since #512 the baseline can't cap. A cap scenario is a "what if use were capped" case on the unit's use as the model supplies it; capping River to dam would also need the licence's months and rate applied to *O*, which nobody has asked for. | *Code*, engine 1.82.0: under `cap`, the room falls by G − GW only. |
| Older runs | A run without `intake_take` (any engine before 1.82.0) is compared by the draws rule. A 1.79.0–1.81.0 run's stored `diverted_loss` is ignored. | The superseded rule is not shown as if it were the decided one. Running the model again gives the intake take. | *Code*, backend `allocations/runUse.ts` reads `intake_take` and `received_at_intake` only. |

## Decided rules 2026-10-09: unit CHIRPS from a reference gauge (issue #500)

The operator decided on 2026-10-09 (issue #500 item 1) that every unit's
CHIRPS is corrected by 12 monthly factors fitted at one reference rain gauge,
and answered every other question of the issue the same day (items 1a–8).
Engine 1.80.0 built item 1 from the issue's original wording instead, and
this section listed its choices as provisional (2026-10-10); a correction
on the issue (2026-10-11) set out the gap. **Decided rules**, built in
engine 1.85.0 (model.md §2.4b, §2.4f, §2.4h, maps.md § MAP for each unit).
Opt-in until engine 1.109.0 (a project without `settings.unitRain` `perUnit`
ran to the bit as before, and per-unit rain was off by default); from 1.109.0
every project with a land unit runs Per unit (FM2). Whether any production run
used a reference gauge under engines 1.80.0–1.84.0 is for a query to
confirm (followups.md § Blocking releases; U1 says why such a run is not an
erratum).

| Item | Decision | Why (source) | What changed |
| --- | --- | --- | --- |
| 1a A unit's level on the monthly factors | A unit's CHIRPS × f(month) × k_unit, k_unit = clamp(unit MAP ÷ the unit's mean annual CHIRPS × f over the MAP period). Without a MAP or a complete year, × f only, with a warning. | The operator. The issue's wording, × unit MAP ÷ the reference unit's MAP, counts a difference twice where a unit's raw CHIRPS already differs from the reference unit's (a unit whose corrected CHIRPS reads 720 mm and MAP is 800 mm, beside a reference unit at 600/600, gets 960 mm). k_unit rescales each unit to its own MAP; the factors keep the season's shape. | *Code*, engine 1.85.0 (`runoff/unitRain.ts`, the `reference` level's `kUnit`). Was × the reference unit's MAP ratio (1.80.0–1.84.0, provisional). |
| 1b The cell the factors are fitted at | The cell the reference gauge sits in; the cell nearest the reference unit's centre only when the gauge has no location. | The operator. A gauge is a point, so its own cell is the like-for-like comparison. | Rain gauges have no map location yet, so the run uses the reference unit's centre cell and records why (`cellReason: 'referenceUnitCentre'`). The gauge's own cell needs a rain-gauge map point: tracked in followups.md. |
| 1c The gauge record the fit reads | The checked gauge rain: after §2.4c zero runs, §2.4d accumulations and §2.4e periods, the rain rule 2 uses (a unit's gauge after rule 1's checks). | The operator. The model already sets these days aside as untrustworthy; fitting on them would pull the factors down by the zeros of a broken gauge. | *Code*, engine 1.85.0 (`gaugeChecked`). Was the gauge as stored. |
| 2 The 0.25–4 clamp | Kept as the hard clamp; a factor outside 0.5–2 warns and is used unchanged. | The operator. CHIRPS can miss half the rain on a ridge, so 2 is plausible but worth a look; beyond 4 it is more likely a unit error or two series of different areas (§2.4b). | *Code*, engine 1.85.0 (`AREAL_RAIN_FACTOR_WARN_MIN`/`MAX`, `outsideBand`, `gaugeMapOutsideBand`). |
| 3 `rnl` or `sat` for units | `rnl` | It covers the whole 1991–2020 MAP period k_unit needs; `sat` starts in 1998. | Already the units' default feed product (`fromUnits.ts`). |
| 4 Minimum years for a unit's CHIRPS mean | 10 complete years (was 5); fewer uses every complete year and warns. | With `rnl` a normally fed unit has all 30 years, so this only guards a short or gappy upload. | *Code*, engine 1.85.0 (`UNIT_MAP_MIN_YEARS`). |
| 5 Forecast rain per unit | The catchment-wide forecast; when it is CHIRPS-GEFS, × the unit's f(month) × k_unit; an uploaded forecast keeps × unit MAP ÷ gauge MAP. | CHIRPS-GEFS is not bias-corrected (§2.4f), so after 1a it would read at raw CHIRPS level against history at the unit's MAP level, and rain would drop where the forecast starts. An upload may already be at gauge level. | *Code*, engine 1.85.0 (`ModelInput.forecastRainSource`); `checkForecastPrefix` still holds. Was × the MAP ratio only. |
| 6 A unit's own gauge | Gets the catchment gauge's §2.4c/§2.4d checks with the catchment's settings; days they set aside fall to the next link (own CHIRPS, levelled). | The operator. A unit's gauge is as likely as the catchment's to log zeros while broken, or a week's rain on one day. | *Code*, engine 1.85.0. Was read as recorded. |
| 7a A unit whose CHIRPS averages 0 mm a year | Unusable: skipped to the next link of its chain, with a warning that it looks broken. A unit with no complete year yet keeps the factors without k_unit. | Read as it is, it gives 0 mm on every CHIRPS day, so the unit makes no runoff. | *Code*, engine 1.85.0 (`chirps: { source: 'unusable' }`). Was the next sub-rule (× factors, or raw). |
| 7b Per-unit rain with no land units | Kept: runs on the catchment rain, with a warning. | As built in 1.78.0. | None. |
| 8 MAP from a grid: 90 % coverage | Kept at 90 %; each proposal shows its coverage when it is below 100 %. | A MAP from 93 % of a parcel stands for all of it; the user should see that. | Frontend: the MAP-from-grid panel (maps.md § MAP for each unit). |

**Also found.** The WAAS MAP surface the client's units take their MAPs
from is not a 1991–2020 mean (model.md §2.4h *The MAP's own period*): k_unit
carries the difference between its years and the MAP period. The `rnl`
delay in architecture.md § Data feeds was checked against the live archive
(on 2026-10-09 `daily/final/rnl/` ended at 2026-08-31).

## Decided rules 2026-10-10: zero flow and the zero-rain fill (issue #507 items 2 and 3)

Raised by the review of provisional answers (issue #507) and answered by the
client's hydrologist on 2026-10-10. **Decided rules**, built in engine
1.81.0. Both are project settings, so another catchment can set its own.

| Item | Decision | Why (source) | What changed |
| --- | --- | --- | --- |
| C3, QF-3: zero-flow stretches in the calibration record | A zero stretch wholly inside the months the river is known to stop (`settings.qualityFlags.zeroFlowMonths`; the client catchment: Feb, Mar, Apr) is trusted and scored. A zero stretch running outside them (when months are set), or longer than 30 days and not wholly inside them, is suspect ("check with the client") and left out of the fit by default. **Revised 2026-10-11 (issue #90 R5-4, engine 1.84.0, issue #523 A1):** a stretch that overlaps the months is trusted as long as it runs no more than 30 days beyond them on each side (a drought year's longer dry season, e.g. mid-January to mid-May); one wholly outside them is suspect whatever its length. Default no months: a length-only rule. The exclusion period stays the manual override. | The hydrologist: the river does stop in dry years in February–April, and the logger has been known to fail. A failed logger reads zero, so trusting every zero stretch (1.62.0) taught the fit a river that dries up more often than it does and moved the EWR figures for the wrong reason; GSIM's zero-flow exemption is built for official stations. This also answers plan.md question 10. | *Code*, engine 1.81.0 (`calibrate/dayFlags.ts` `zeroFlowSuspect`, `qualityFlagSettings.ts`); Calibration → Calibration record → *Months the river stops*. Project data: set Feb–Apr on the client project. |
| B2: CHIRPS fill inside a flagged zero-rain run | Each day is decided on its own: CHIRPS more than 2 mm → missing, filled with bias-corrected CHIRPS as before; 2 mm or less → the gauge's zero is kept as dry. The threshold is `settings.zeroRainRuns.fillAboveChirpsMm`, default 2 mm. A day with no CHIRPS reading is set aside as before. | CHIRPS reports too many light-rain days (calibration research D7), and the days filled were mostly those, so the fill made the catchment wetter than it was and hid the dry spells CR-13's recession checks read. Per-month linear scaling fixes volume, not wet-day frequency. | *Code*, engine 1.81.0 (`rain.ts` `zeroRainMask`, `resolveZeroRain`); Settings → Rain gaps → Flagged rain. The CHIRPS factors don't move. |

## Provisional decision 2026-10-23: which record a gauge inside the network is checked on (issue #554)

Asked by the operator on 2026-10-23 (PR #562) and decided by the coordinator as
**provisional, to be confirmed by the client's hydrologist**; built in engine
1.90.0 (model.md §2.10k). Not a workbook column: b023 has no gauge record
inside the network, so the regression suite's deviation list (above) is
unchanged.

| ID | Decision | Why (source) | What changed |
| --- | --- | --- | --- |
| **G2** | A gauge inside the network with both a gauge and a logger record is checked on **one** of them everywhere: the kind of the record the run's calibration statistics score, as resolved (at the outlet `pickObservedKind`: the kind asked for in Settings when the outlet has it, else its gauge record, else its logger; at a calibration site, the kind asked for when the site has it, else its first record), when the gauge has that kind, else the gauge's own gauge record, else its logger (`gaugeCheckKind`). The plausibility checks there, the checks-only series and its fit statistics, and the EWR test against observed flow at a gauge EWR site all read it. | The three are read side by side on Runs & results as evidence about one point of the river; judged on different instruments (a rated weir and a level logger with its own rating, model.md §2.10a), they can disagree for reasons that have nothing to do with the model. Discharge uncertainty differs by instrument and is largest at low flows, where the EWR test bites (±50–100 % at low flow: [McMillan et al. 2012]), so a like-with-like comparison needs one instrument per site. The scored kind is the instrument the run's own calibration statistics use, so the checks at the gauges follow the run's choice, and a kind asked for that isn't there falls back the same way everywhere. When the run scores the outlet it is the outlet's resolved kind, the one the plausibility checks at gauges have read since 1.4.0. | *Code*, engine 1.90.0 (`run.ts` `ewrAgreementSites`, `plausibility/index.ts` `scoredKind`): before, the EWR test at a gauge site read the kind asked for in Settings when the gauge had it, else its first record, and the plausibility checks at a gauge the outlet's resolved kind even when the run scored a calibration site of the other kind. So with no kind asked for, an outlet with only a logger and a gauge with both, the plausibility checks read the gauge's logger and the EWR test its gauge record. A project whose gauges have one record each, or whose outlet has the kind asked for and scores the outlet, gets the same checks and EWR test as before. Pinned by `run.checkGauges.test.ts` › "one record per gauge" (the EWR test, the plausibility checks and the checks-only series agree) and the invariant `checkGaugeRecords`. When nothing is scored (no outlet record, no site) the kind asked for in Settings is used, as the EWR test used it before. |

## Provisional decisions 2026-10-23: rainfall stations (issue #553)

The operator decided the station rule on 2026-10-23 (issue #553): an area's
rain is its station × clamp(area MAP ÷ station MAP) on the station's days,
and on its gap and unreliable days the area's CHIRPS corrected against a
station with monthly factors. For a **unit** the gap days take the
corrected CHIRPS as is, without the MAP ratio (decided). Built in engine
1.91.0 (model.md §2.4i). Opt-in: a project without `settings.rainStations`,
and every area without an assignment, runs to the bit as before, and no
migration assigns one. Not a workbook column: b023 has no stations, so the
regression suite's deviation list (above) is unchanged. The calls below were
made in the build and are **provisional, to be confirmed by the client's
hydrologist**.

| ID | Decision | Why (source) | What changed |
| --- | --- | --- | --- |
| **RS1** | The **catchment's** gap days take the catchment CHIRPS × the pairing's factors **as is**, without catchment MAP ÷ station MAP on top, the same call as a unit's. | One rule for both areas (the operator: "only the area differs"). The catchment CHIRPS is already an areal mean over the catchment, and the factors carry the station's season and bias; × the ratio as well would count the station-to-catchment difference twice, as the operator found for a unit. The cost is a step where a gap starts when the catchment's CHIRPS level, corrected, sits away from station × ratio. | *Code*, engine 1.91.0 (`runoff/stationForcing.ts` `stationAreaDays`). |
| **RS2** | The **catchment MAP** is the land units' area-weighted mean MAP (Σ MAP × area ÷ Σ area, every farm with an area) unless `catchmentMapMm` is entered; with a land unit missing a MAP there is none and the ratio is 1, with a warning. | The operator's default (issue #553, "the catchment MAP is the area-weighted mean of the units' MAPs, unless the user enters one"). A mean over only the units that have a MAP would stand for an area it doesn't cover, so a missing MAP refuses the ratio rather than guess it. | *Code*, engine 1.91.0 (`catchmentMapOf`). |
| **RS3** | Under a catchment station the stored catchment gauge isn't read at all: no §2.4b fit against it, no §2.4c–§2.4e on it, no double-mass check, and the **areal correction (§2.4g) is off**, with a warning. The station's own record gets §2.4c/§2.4d; the catchment's dated lists and §2.4e periods apply only to the station flagged as the catchment gauge (`ModelInput.stations[id].isCatchmentGauge`). | The station rule names the catchment rain fully; reading the gauge beside it would make two catchment rains. × catchment MAP ÷ station MAP already takes point rain to the catchment's level, which is what the areal factor does too. The dated lists and periods were made for the gauge's record, so they follow it, never another station. | *Code*, engine 1.91.0 (`prepare.ts` `stationWork`, `runoff/stationRecord.ts`). Switching the catchment to a station replaces the §2.4b factors with the pairing's, so results change and a refit is due. |
| **RS4** | After a station unit's station and corrected CHIRPS, its rain is the catchment forcing **× 1** (no MAP ratio, no areal factor), and its forecast days the catchment forecast × 1, also for a CHIRPS-GEFS forecast. | The station sets the unit's level only on its days; the catchment forcing is a different area's rain, and there is no unit factor to level it with that wouldn't again be a MAP ratio. A forecast per station pairing (CHIRPS-GEFS × f) would need the forecast at the unit, which isn't fed. | *Code*, engine 1.91.0 (`runoff/unitRain.ts`, rule `'station'`). |
| **RS5** | **Correctness fix, not provisional.** Under a catchment station, §2.4h rule 2 (and the gauge-MAP fill of a unit's gaps and its forecast's multiplier) divides by the MAP level the catchment rain is at, station MAP × *r*, instead of `settings.unitRain.gaugeMapMm` (which still switches rule 2 on). | Rule 2 scales the catchment rain to the unit's MAP: unit MAP ÷ the MAP that rain is at. Under a catchment station that rain is station × *r*, so dividing by the gauge MAP (the station's MAP, as the backend writes it) divided by the station's MAP twice: a unit at 750 mm on a station at 600 under a catchment ratio of 1.27 read station × 1.27 × 750 ÷ 600, 27 % high. | *Code*, engine 1.92.0 (`runoff/unitRain.ts` `unitRainRecipes`; 1.91.0 divided by the station MAP twice); `stationForcing.test.ts` › "rule 2 under a catchment station". Without a catchment station, unchanged to the bit. |
| **RS6** | A pairing's **complete years** count a §2.4d multi-day accumulation's days as read: a year is complete when the station's checked record **as the forcing reads it** (spread windows included) and the CHIRPS at it have a value every day. The factors still leave every window out, day by day. Days with no known total still break a year: a blank outage and the reading set aside after it, a listed window with no reading (only the catchment gauge has listed windows), a window's blank days run as recorded. | The total is the station's own reading and the forcing spreads it over the window, so the station supplies those days; only the split between them is CHIRPS's, which is why the fit leaves them out. WMO-TD/No. 341 (1989, *Precipitation Total*) accepts accumulated amounts within a month in lieu of daily totals and counts a month missing only when a day and its accumulated total both are; Lynch (2004, WRC Report 1156/1/04, §6.3, Tables 22–23) marks a month with a reliable accumulated total usable ("$") and one with a missing day incomplete. Counting on the fit's record refused a station with an accumulation in every year (a gauge not read at weekends) outright. WMO caps each accumulation at 3 days; a §2.4d window holds up to 7 blank days and its reading (longer is an outage), and Lynch's flag sets no cap. | *Code*, engine 1.96.0 (`runoff/stationPairing.ts` `completeYears`, `runoff/stationRecord.ts` `forcing`); `stationPairing.test.ts` › "multi-day accumulations and complete years"; `stationRecord.test.ts` › "the forcing’s record holds every day the fit’s record holds" (seeded random stations: the record the years count on reads every day the fit's does, with the same value, unreliable periods across a window included). Factors unchanged; only whether a pairing is refused (and `commonYears`) moves. **Not an erratum:** 1.91.0–1.95.0 counted as model.md §2.4i then read ("every day a reading", the fit's record), warned on every refusal, and stations are opt-in. |
| **RS7** | **Supersedes RS1's level note (decided 2026-10-28, issue #612).** An area's CHIRPS is corrected against the correcting station's rain **at the area's MAP** (station × *r*), over the **area's own CHIRPS**: f_a(*m*) = Σ (station × *r*) ÷ Σ CHIRPS_a, one pairing per (station, area). The corrected CHIRPS is still applied as is. A gap's patching priority (`patch`) lists other stations, each × its own area MAP ÷ station MAP, and CHIRPS in the user's order (default [CHIRPS]); a patch station is unusable only when it fills none of the main station's gaps in the run's history, the run window less its forecast tail (no minimum years; the 5-year rule stays on the CHIRPS fit). The catchment's station follows the same rule. | The client asked for CHIRPS bias-corrected against the MAP-adjusted station rain and for each station used to patch adjusted to the unit's MAP. Up to 1.104.0 the factors were fitted against the CHIRPS at the station's cell (Σ station ÷ Σ CHIRPS_station) and applied to CHIRPS_a, so a gap day was CHIRPS_a × station ÷ CHIRPS_station: its level from the station, its gradient from CHIRPS, and not at the area's MAP (the step RS1 accepted). Fitting station × *r* against CHIRPS_a makes the numerator and the denominator describe the same place, so the corrected CHIRPS has station × *r*'s monthly totals on the shared days and a gap sits at the area's MAP; fitting × *r* against the cell would count the station-to-area gradient twice (in *r* and in CHIRPS_a ÷ CHIRPS_station). | *Code*, engine 1.105.0 (`runoff/stationPairing.ts` `fitStationPairing`, `runoff/stationForcing.ts` `stationAreaDays`, `resolvePatchSources`, `stationPatchUsability`); `stationPairing.test.ts` (× *r* numerator, mass check, area CHIRPS read), `stationForcing.test.ts` (chain order, per-station ratio, skipped and idle stations, the level invariant, fingerprint marker). Results change for every project with stations; fits made before read "Forcing changed since fit" (`stationFit` marker). The station's cell (and `sites`) now feed only the record checks. **Not an erratum:** 1.91.0–1.104.0 ran the rule model.md §2.4i then stated, decided on 2026-10-23; this is a decided change of rule, recorded per run by its engine version. |
| **RS8** | **Decided 2026-12-03 by the operator (PR #986), provisional pending the client's hydrologist as RS6 is.** A pairing that can't be fitted (fewer than 5 complete years in common, or no station record) **levels** the area's CHIRPS instead of dropping it: one factor in every month, k = clamp(the station's MAP × *r* ÷ CHIRPS_a's mean annual rain over the MAP period's complete years, else every complete year), so the gaps sit at the station days' level (the area's MAP when scaled) with CHIRPS's own season and no monthly bias correction. Still refused without CHIRPS for the area, without the station's MAP, or with CHIRPS that has no complete year or averages 0 mm. | A new logger (a few months of record) as a unit's main station refused the pairing, so every earlier day fell to the catchment rain × 1 and, with none there, to 0 mm: a client unit ran dry from 1981 to 2026 beside 45 years of CHIRPS. Levelling to MAP is what a CHIRPS-driven unit already gets (§2.4h rule 3); with under 5 years the station can't say how CHIRPS's season is biased, but the MAP (a long-term figure, not the short record's) says how much rain falls in a year. | *Code*, engine 1.124.0 (`runoff/stationPairing.ts` `fitStationPairing`, `levelOf`; `runoff/chirpsMean.ts`; `StationPairingFit.levelled`, `notLevelled`); `stationForcing.test.ts` (a unit and the catchment on a four-year station take CHIRPS × k before its record, the year total at the unit's MAP; no station MAP: refused as before; a resumed run pins k). Results change only for areas whose pairing was refused; fits made on them read "Forcing changed since fit" (their factors change). For the catchment's own station this can also move an unset run start back to the first CHIRPS day (model.md §2.4i *The catchment under its station*), so every statistic over the run window changes with it (`stationForcing.test.ts` pins the start); a pinned levelled pairing (a snapshot, an outlook or ensemble member) still reports `levelled`, its months not fitted (`stationPairing.test.ts`). **From engine 1.125.0** (the operator, 2026-12-09, issue #1006) an area may choose the level over the monthly fit even with 5+ years in common ("Level CHIRPS to the MAP only", `RainStationAssignment.levelOnly`; `levelled.chosen`); off by default, so no stored project changes; a tick that can't be levelled falls back to the monthly fit with a warning (model.md §2.4i *Level CHIRPS to the MAP only*). **Not an erratum:** 1.105.0–1.123.x ran the rule model.md §2.4i then stated; this is a decided change of rule, recorded per run by its engine version. |

## Provisional decision 2026-10-24: the EWR split's MAR period (issue #553; every run from engine 1.105.0, FM1)

The operator decided on 2026-10-23 (issue #553, "Calls made") that a
project may split the EWR between its units by **the flow share** (the
default) or by **each unit's natural MAR** ÷ the units' total
(`settings.ewrSplit`, model.md §2.5b), which differs only under runoff from
each unit's own rain. Built in engine 1.94.0. Opt-in: the default runs to
the bit as before (`run.ewrSplit.test.ts` › "the flow share", and the rain
forcing guard `unitRain.golden.test.ts`, which pins every other summary
field and series). Not a workbook column: b023 splits the EWR by its
fragmentation shares only, so the regression suite's deviation list (above)
is unchanged. The issue left one call open for the hydrologist, made in the
build and **provisional, to be confirmed by the client's hydrologist**.

From engine 1.105.0 (issue #615, FM1) the choice is gone: every run splits
the EWR by each unit's natural MAR, under both flow generation methods, so
ES1's period applies to every run with a land unit; with no runoff over it
the split falls back to the units' areas. Issue #616 (also engine 1.105.0)
retired the flow share itself: the same natural MAR share splits the flow
under Fragmentation and sets the land-cover threshold and the senior claims.

| ID | Decision | Why (source) | What changed |
| --- | --- | --- | --- |
| **ES1** | A unit's natural MAR is its own GR4J natural runoff (before land cover and base flow, each day counted when above 0) summed over the run's **complete water years** (1 Oct – 30 Sep, historical days only, never a forecast tail's); a run with no complete water year takes **every historical day** instead, and says so in its note. With no runoff over the period the flow share split the EWR (engines 1.94.0 – 1.104.x; from 1.105.0 the units' areas split the flow and the EWR, FM1). A resumed run (a seasonal outlook's members) takes the capture run's shares, and from 1.105.0 a re-run outlook member its base run's. | The issue proposed "the run's complete water years". A part year at either end would weight its season: a run starting in January counts a wet summer and no dry winter, and units whose runoff differs by season (a wetter unit's share is higher in the wet months) would move with the start date. Whole water years keep every season once per year, as the WR2012 check's MAR is taken (model.md §2.10c). A forecast tail's days are not a record, and taking them in would move the historical days' requirement (K1). A fixed reference period (say 1991–2020, as the unit MAP period) was the alternative: it would keep the shares from moving with the run window, but the units' natural runoff exists only over the run, so the run's own years are the only period every run has. The hydrologist should say whether a fixed period is preferred, and whether a whole run without a complete water year should rather refuse the split. | *Code*, engine 1.94.0 (`network/ewrSplit.ts` `ewrSplitDays`, `naturalMarShares`; `run.ts` `planUnitShares`, `planEwrSplit` before 1.105.0); under both methods from 1.105.0 (FM1), and from issue #616 the period of every unit share (the flow under Fragmentation, the land-cover threshold, the senior claims). Pinned by `run.ewrSplit.test.ts` (the period, the shares, the fallbacks, two units on one station, a gauge site's requirement and shortfall, a hands-off EWR flow, calibration's refill, resume and the forecast tail) and the invariant `checkEwrSplit`; `verify/` writes it from model.md §2.5b. |

## Provisional decisions 2026-10-27: the gap-filling product (issue #604 R4-B)

Issue #604 (D15, D16) adds two products to our rain data copy: ERA5-Land
(0.1°, about 5 days behind), which has the best daily skill of the open
products in the Western Cape where CHIRPS is weakest (de Waal et al. 2025:
daily r 0.57 for ERA5 against 0.25 for CHIRPS v2 at 22 SAWS/ARC gauges), and
IMERG Late (0.1°, about 14 h behind) for the days before CHIRPS' preliminary
values appear. Engine 1.101.0 lets a project choose which fills the catchment
rain's blank days (`settings.gapRain`, model.md §2.4b *Gap-filling product*,
`gapRain.ts`). **Opt-in**: absent or null is CHIRPS alone, and such a run is
bit for bit what it was (`gapRain.test.ts` › "absent, null and CHIRPS alone run
bit for bit the same, even with ERA5-Land and IMERG in the input"). Not a
workbook column: b023 fills from CHIRPS only, so the regression suite's
deviation list (above) is unchanged. The calls below were made in the build
and are **provisional, to be confirmed by the client's hydrologist**.

| ID | Decision | Why (source) | What changed |
| --- | --- | --- | --- |
| **GR1** | Each product, and each IMERG version, is bias-corrected against the catchment rain on **its own fit**: §2.4b's monthly linear scaling with its minimum sample, pooled fallback and 0.25–4 clamp, on the same suspect days left out (judged against the project's CHIRPS, as the run's own zero-run mask judges them). Always monthly: `chirpsBiasCorrection: 'none'` is for a CHIRPS series already corrected, never these. Over the whole record: CHIRPS' fit ranges mark CHIRPS' eras, not the other products'. | A factor fitted to CHIRPS says nothing about ERA5-Land's bias (D15). IMERG V08 Final is due in late 2026, and its retrieval differs from V07's, so a factor fitted on one version mustn't correct the other (D16). | `fitGapProducts`; `chirpsBiasFactors` takes `against`. |
| **GR2** | ERA5-Land always gets the **wet-day threshold and quantile map** of §2.4b *Quantile map*: a 1 mm wet day (ETCCDI's R1mm), ERA5-Land's own threshold raised until it is wet as often as the catchment (Schmidli et al. 2006's frequency step), then empirical quantile mapping of the wet days per calendar month (season when a month has fewer than 30 wet days), each month's corrected total kept. IMERG gets the factor alone. | A reanalysis drizzles: ERA5 has the highest wet-day frequency of the products de Waal et al. compared, and spreads a storm's rain over more days at lower intensity (Beck et al. 2019), which GR4J turns into too little flow. Threshold + empirical QM is the standard correction for both faults (Teutschbein & Seibert 2012; Gudmundsson et al. 2012 rank the non-parametric mappings best). IMERG fills a few days a year at most, and its record in the cache is too short for a wet-day table. | `GAP_ERA5L_WET_DAY_MM`; `gapRain.test.ts` › "a wet-day threshold and quantile map take its drizzle away". |
| **GR3** | `chirpsThenEra5l` fills from ERA5-Land **only a blank day CHIRPS has no value for**; `era5l` replaces CHIRPS as the gap fill outright (CHIRPS' fit is still reported). | CHIRPS v3 is the record the project's fits and checks were built on; ERA5-Land is a cross-check and fallback (D15). | `applyGapRain`; `rain_source` 5. |
| **GR4** | IMERG Late fills only **days after the last reading of the chosen products** (as stored, not only in the run), the newest version with the day first, and each day records its version (`summary.gapRain.segments`). A blank day inside the record is never IMERG's. | D16: IMERG covers the days until CHIRPS' preliminary value appears; inside the record CHIRPS (or ERA5-Land) is the better product. | `rain_source` 6; `gapRain.test.ts` › "IMERG Late for the recent days". |
| **GR5** | The **double-mass check** runs against each product as against CHIRPS (§2.10a), reported per product, with a warning when a break sits in a record the product fills. | A break in either series moves the factor of the era it fills; CHIRPS' check can't see ERA5-Land's. | `summary.gapRain.products[].doubleMass`. |
| **GR6** | Not under a catchment rainfall station (§2.4i: its pairing fills its own gaps from CHIRPS), nor for a land unit's own CHIRPS under per-unit rain (§2.4h): the choice is the outlet gap fill's. | Those paths fit their own CHIRPS factors at a point or a unit; a product there would need its own pairing, which issue #604 doesn't ask for. | A warning under a station. |

## Provisional decisions 2026-10-27: daily reference ET (issue #604 R5-E)

Engine 1.104.0 lets GR4J run on a **daily FAO-56 reference ET** record
(`evap_et0_mm`, model.md §2.4a *Daily reference ET*, `et0Daily.ts`):
AgERA5 v2.0 from our copy through an `agera5_et0` data feed, with ET₀ we
compute from NASA POWER's daily weather on the newest days, or a station's
own record. **Opt-in**: a project without the series runs bit for bit as
before (`et0Daily.test.ts` › "without the series: bit-identical …"), and one
under pan coefficient × A-pan changes only by a summary and a warning. Not a
workbook column (b023 has monthly A-pan only), so the regression suite's
deviation list is unchanged. The calls below are **provisional, to be
confirmed by the client's hydrologist**.

| ID | Decision | Why (source) | What changed |
| --- | --- | --- | --- |
| **ET1** | Read **only under a monthly PE row**, and **as it stands** (factor 1), replacing the row's share on the days it has a value ≥ 0; the row on every other day. Never under pan coefficient × A-pan, never for crop demand or dam evaporation. | FAO-56 ET₀ is the quantity a reference-ET row from the map holds (maps.md § Evaporation from the map), so no conversion is needed; turning it into A-pan needs the pan coefficient, which is the modeller's call (question 4). Demand and the dams are calibrated on pan values (§2.3, §2.7a). | `runoffForcing`; `summary.et0Daily`; a warning under pan. |
| **ET2** | On the newest days AgERA5 doesn't hold yet, the feed writes **ET₀ we compute with FAO-56 eq. 6 from NASA POWER's daily weather** (MERRA-2-based, 0.5°, nearest point to each 0.1° cell), and replaces those days with AgERA5's once its month lands (a 75-day re-read). No bias correction between the two. | AgERA5 is copied a month at a time about a week behind (issue #604 R5-E); POWER is 2–7 days behind with no sign-in. Both are FAO-56 Penman-Monteith on reanalysis weather, so they differ by their inputs, not their method; a fit between them would need years of overlap the fallback window (120 days) doesn't keep. The difference reaches only the last few weeks of a run. | `feeds/fromMirrorEt0.ts`; the feed's `powerDays`. |
| **ET3** | The feed's value is the **area-weighted mean of the 0.1° cells** holding the catchment boundary's 0.05° cells, leaving out cells with no value (the sea) and renormalising; to 0.01 mm. | ET₀ varies smoothly in space; a coastal catchment's sea cell has no ET₀ and shouldn't count as 0. | `et0FromMirror`. |

## Provisional decision 2026-11-25: an applicant's dam on the river (issue #831, engine 1.121.0)

The evidence pack's `protectsEwr` check (evidence-pack.md § The river
abstraction checks) used to leave out what an on-channel dam catches, as a
documented scope limit. From engine 1.121.0 an application's dam on the river
is one of its river takes. The calls below were made in the build and are
**provisional, to be confirmed by the client's hydrologist**; finding **RD1**
above lists them among the known limitations.

| ID | Decision | Why (source) | What changed |
| --- | --- | --- | --- |
| **DR1** | What an applicant's dam catches of the **upstream flow** is a take, judged with or without demand and even when the unit's abstraction starts after the run; its share of the unit's **own runoff** isn't counted. | The upstream share is water the river below loses (model.md §2.7); §2.7g sets only demand to 0 before the abstraction date, so the dam still fills. The own-runoff share is an off-channel dam's catchment, not the river's flow. | `nodeRiverWorks` kind `dam`. |
| **DR2** | Only a **pass-inflow release with no outlet cap** keeps the EWR below it: up to the EWR at the node, or amounts above 0 in every month. A fixed release, a hands-off flow, or a pass-inflow release through a set outlet doesn't count. | Pass inflow is the compensation-flow condition the engine runs (§2.7 Releases); a fixed release stops at dead storage, a hands-off flow binds abstractions not the dam's catch (§2.7h), and the outlet caps the release (X = MIN(…, outlet, …)), so on a high-flow day it can fall short. The conservative side: it stops issue, never passes one. | `passInflowCovers`. |

## Open questions for the hydrologist

1. **H1 (closed 2026-09-26):** the base-flow reset was never replaced; engine
   1.0.0 removed the legacy model instead, and GR4J, which conserves water at
   the event scale, is the only runoff model (issue #16). The operator
   assumed the hydrologist's agreement and waived the review session that
   was to come first; the hydrologist can still question GR4J's results.
2. **N1 (confirm the decision; provisionally decided 2026-10-01, above):** abstraction = crop requirement ÷
   application efficiency e per farm, with a share β of the losses returning
   the same day (engine 0.16.0; new farms e = 0.90, drip, the client's
   default since issue #90, β = 0.5; old return flow r
   became e = 1 − r, β = 1). Are the defaults and the per-system values right
   for the catchment, and should e be per crop instead of per farm?
3. **N2 (confirm the decision; provisionally decided 2026-10-01, above, and the unknown-area estimate changed in engine 1.63.0):** engine 0.16.0 evaporates k_lake × A-pan from
   each dam's surface (A = A_full × (S/cap)^0.7, k_lake = 0.75 A-pan based),
   adds the rain on it, and seeps an optional fraction of storage into the
   outflow; an unknown area is 7.2 · C^0.77 m² from engine 1.63.0 (capacity ÷ 3 m before; W6). Which dams have surveyed
   areas (or area–volume curves), is 0.75 × A-pan right for the region, and
   should the land runoff area exclude the dam surfaces?
   **Decided 2026-10-10 (the client's hydrologist, issue #507 item 4, 6.3a):**
   dam evaporation converts A-pan to S-pan with the **WR90 lake factors,
   Taljaard (2023) pan conversion** preset (model.md §2.7a item 4), a project
   setting (the client project's switch is an operator task); A-pan stays for
   crop demand only. The flat 0.75 default is unchanged for other projects.
   The surveyed areas and the land runoff area remain open.
4. **N3 (provisionally decided 2026-10-01, above):** engine 0.14.0 carries effective rain over through a one-bucket
   soil-water store (25 mm by default), on a simulated hydrologist's
   recommendation. Confirm the approach and the store size for the catchment's
   soils and root depths (0 turns it off). The crop factors are A-pan based in
   the code; confirm the project's factors were derived against A-pan.
5. **N4 / Q3, Q18 (confirm the decision; provisionally decided 2026-10-01, above):** engine 0.16.0 caps a transfer at
   the receiver's room (free space + that day's demand; from engine 1.29.0
   + a fixed release's floor, from 1.70.0 its MIN(amount, outlet) in full,
   so a full dam with a fixed release takes back what it releases and
   passes it below), runs rules by priority, shares equal priorities pro
   rata (from 1.70.0 proportional rationing, never first capped at the
   source's free water, issue #90 Q25), and settles transfers before
   the source irrigates. Is that how the schemes are operated?
6. **Q17 (confirmed by the client's hydrologist 2026-10-10, issue #507 item 4: an EWR shortfall is charged to upstream farms pro rata to net impact):** engine 0.17.0 assesses the EWR at the
   outlet and every gauge and charges each site's shortfall to the farms
   upstream pro rata to their net impact (at most what each took; the rest is
   natural), a farm under several sites carrying the largest charge. Are the
   gauges the right EWR sites, or should only designated sites count (WP-3.7)?
7. **Q13 (confirmed by the client's hydrologist 2026-10-10, issue #507 item 4: a non-irrigating farm's charge reads "store less / pass inflow"):** engine 0.17.0 splits the EWR charge into
   an irrigation part (a supply cut) and a *store less / pass inflow* part, so
   a farm with no demand is never asked to irrigate less; the volume left is
   never below 0 and a cut beyond the equitable share is flagged. Is the
   storage part to be written as a release or bypass condition?
8. **Q11 (confirmed by the client's hydrologist 2026-10-10, issue #507 item 4: the equitable share is a fairness benchmark only):** engine 0.17.0 labels the equitable share
   a fairness benchmark, never a gain, with the footnote "Not an allocation or
   licence condition." Is a network-aware allocation on authorised volumes
   (NWA Schedule 3 item 6) wanted, and from which data (licences, WARMS)?
   (Q1 is resolved: engine 0.9.0.)
9. **B2:** are the flagged zero-rain runs on the client catchment missing
   data (engine 0.15.0 fills them from CHIRPS by default) or real dry spells
   (list them as keep-dry)? Are there other bad stretches to list as missing
   ([plan.md § Questions, *Zero-rain runs*](./plan.md#questions-for-the-client))?
   **Provisional decision 2026-10-01:** keep treating them as missing by
   default; which runs are real needs the station's records ([calibration-research.md § Provisional decisions](./calibration-research.md#provisional-decisions-on-the-hydrologists-questions-2026-10-01)).
   **Decided 2026-10-10 (issue #507 item 3, engine 1.81.0):** inside a
   flagged run only the days CHIRPS reads more than 2 mm on are filled; the
   rest keep the gauge's zero (§ Decided rules 2026-10-10 above).
10. **B4:** do the station's records (observer logs, "accumulated" flags in
    the source files) confirm which readings are multi-day totals? Engine
    0.20.0 spreads every reading its check flags; list a real one-day storm
    under keep-as-recorded, and a known unread stretch the check misses under
    also-spread. Engine 1.70.0 counts blank days only up to 7 in a row and
    sets aside a large reading after a longer outage (model.md §2.4d): is 7
    days the right limit for the client's stations? Where a flagged window reads far less than CHIRPS over it (a
    gauge left unread also loses water to evaporation and overflow), should
    its total be scaled up, or the days treated as missing instead?
    **Provisional decision 2026-10-01:** keep the thresholds and the gauge
    total as recorded until the observer logs are seen ([calibration-research.md § Provisional decisions](./calibration-research.md#provisional-decisions-on-the-hydrologists-questions-2026-10-01)).
11. **Q5 (confirm the decision; provisionally decided 2026-10-01, above):** irrigation stops at the dam's minimum
    operating level (dead storage), and transfers keep the higher of their own
    minimum and that level (engine 0.16.0). Which dams keep a reserve, and how
    much?
12. **A1–A7 (confirm the Reserve method, plan.md question 17):** built from
    the literature (model.md §2.9c, §2.9d), none signed off. Below a rule
    table's driest point, scale the requirement with the flow (as built) or
    hold it at the drought flow (A1)? Linear or log interpolation between %
    points (A2)? (**Confirmed 2026-10-10**, #90 EWR assurance rules: A1
    scale with the flow, A2 linear.) The natural percentile from the run (default) or the
    gazette's curve, and is ±15 % the right natural-MAR tolerance (A3;
    **confirmed 2026-10-10**: from the run, ±15 %, #90 B3)?
    Should the daily charge follow the rule table (A4)? Low flows on base
    flow, with which α and passes (A5; **decided 2026-10-10**: on total flow,
    #507 item 6; the option's filter checked against Hughes, Hannart &
    Watkins 2003 on 2026-10-12, one pass, α 0.995, engine 1.87.0)? How is a high-flow event found in
    daily flow (A6), and should events be capped by natural events, counted
    per water year, and checked against the DRM's high-flow volumes (A7)?
    **Provisional decision 2026-10-01, to be confirmed by the client's
    hydrologist:** keep A1–A7 as built; the rule tables themselves need the
    client's gazette ([calibration-research.md § Provisional decisions](./calibration-research.md#provisional-decisions-on-the-hydrologists-questions-2026-10-01)).
13. **L1 (confirm the decision):** engine 1.35.0 classes a scenario's
    `node.insert` of a priority other water user as a changed assumption, not
    the applicant's proposal, because it curtails the farms above it
    (model.md §2.7c). Is a new priority use placed above existing farms the
    applicant's to propose, or always the authority's to rank?
14. **L2 (decide, issue #90):** engine 1.37.0 applies a licence's months of
    use and maximum rate to the draws (the dam, the river pump, a water
    user's river take) and not to water going into the dam, so a winter-fill
    licence leaves the dam full and the summer's demand unmet, which
    understates use downstream. Should they limit the river-side takes and
    the dam's inflow instead? (Its other half, a day no licence of the
    source is in force, is provisionally settled in engine 1.70.0: not
    capped, its use not counted; § Provisional decisions 2026-10-03. Confirm
    it with Q24.)
15. **W1 (decide, issue #123):** engine 1.44.0 holds a domestic or
    municipal object's basic-needs floor (25 l a person a day) under a
    restriction, with or without a full allocation (from engine 1.70.0 the
    floor of the registered use, MIN(floor, KF × demand), on either kind of
    restriction), but a full allocation alone rescales the object, floor
    included, to the unit's registered volume. Should a full allocation hold the floor too (domestic use and
    basic human needs aren't licensed uses), or keep the rescale and report
    the days it takes the object below the floor?
16. **R2 (confirmed as built by the client's hydrologist 2026-10-11, issue #90 R2; the pools settled the same day):** engine 1.65.0 lets each of a
    unit's demands draw on a river abstraction of its own beside the dam
    ([model.md §2.7j](./model.md)). Not a workbook departure: b023 has no
    such abstraction, and with no water source set the run is the
    workbook's. The choices to confirm: the abstractions take after the dam
    side, from the flow passing the dam with its spill, before the unit's
    return flows and river off-takes; they keep the unit's hands-off flow
    (the EWR only when it says so); they share the river by the demand
    objects' supply order; a pool refills only from the flow above what must
    pass, starts full and gains no rain. Engine 1.66.0 adds a measure on top,
    changing no flow: each abstraction's pump-limited demand (what its pump
    left unmet while the flow its level left, or its own pool, had it); to
    confirm with the rest that this is the reading a hydrologist wants.
17. **R3 (confirm the decisions, issue #408):** engine 1.73.0 lets a unit's
    crop demand be split by share between its own dam, the river at the unit
    and the dam of another unit ([model.md §2.7k](./model.md)). Not a
    workbook departure: without a table the run is the workbook's. The
    choices to confirm: fixed shares, each source asked for its share only
    (no cascade from one source to the next); the other unit's dam gives the
    same day, after its own unit's demand and release, from what it holds
    above dead storage, before it spills, pro rata between the units drawing
    on it; only a dam upstream or on another branch (does the client have a
    dam downstream pumping up to a unit above it?); no losses on the pipe.
18. **R4 (confirm the decisions, issue #444):** engine 1.75.0 lets the
    reach below a node lose a share of its flow into the bed, up to a daily
    cap ([model.md §2.6b](./model.md)). Not a workbook departure: off by
    default. To confirm: the form MIN(cap, f × outflow) with f ≤ 1 (1 with a cap being WRSM's Bedloss); the
    loss leaving the catchment, never returning as baseflow lower down; the
    priority users' claims grossed up for the reaches on their way and the
    pragmatic EWR's fragments not. Since engine 1.76.0 a Reserve table's
    natural curve, the WR2012 check and the calibration's MAR penalty read
    the natural flow net of the natural bed losses (the losses are the
    river's, and WR2012's naturalised flows are net of WRSM's Bedloss): is
    that how the Reserve at a site below a losing reach should be read?
19. **G2 (confirm the decision, issue #554):** engine 1.90.0 checks a gauge
    inside the network that has both a gauge and a logger record on one of
    them everywhere (plausibility checks, the EWR test against observed
    flow, the checks-only hydrograph and its fit): the kind the run's
    calibration statistics score, else the kind asked for in Settings, else
    the gauge record. To confirm: is the scored instrument the right one to
    judge every inner gauge on, or should each gauge be checked on its own
    most trusted record (a rated weir over a logger, say), whatever the
    run scores?
20. **ES1 (confirm the decision, issue #553):** engine 1.105.0 splits the
    EWR between units by each unit's natural MAR under both methods (FM1,
    issue #615), and by the same share the flow under Fragmentation, the
    land-cover low-flow threshold and the senior users' claims (issue #616),
    taken over the run's complete water years, or the whole run
    when it has none. Also to confirm (issue #619): shares from each unit's
    own natural runoff, which add up to 1 and give the cumulative natural
    MAR at every site, rather than accumulated-flow shares. To confirm: is the run's own complete water
    years the right period, or should it be a fixed reference period; and
    should a run without a complete water year refuse the split rather than
    take every day?
21. **RS6 (confirm the decision):** engine 1.96.0 counts a multi-day
    accumulation's days as read when it counts a station pairing's complete
    years (its total is known and spread by §2.4d), while the factors still
    leave the window out. To confirm: is that right for the client's
    stations, and should a long accumulation (WMO's normals guidance allows
    3 days; §2.4d windows run to 7 blank days) break its year instead?

## References

- [Allen et al. 1998]: Allen, Pereira, Raes, Smith. *Crop evapotranspiration*. FAO Irrigation and Drainage Paper 56.
- [Beven 2012]: Beven. *Rainfall-Runoff Modelling: The Primer*, 2nd ed. Wiley.
- [Dastane 1974]: Dastane. *Effective rainfall in irrigated agriculture*. FAO Irrigation and Drainage Paper 25.
- [Green 1985]: Green. *Estimated irrigation requirements of crops in South Africa*. Memoirs on the Agricultural Natural Resources of South Africa 2, Soil and Irrigation Research Institute.
- [Beck et al. 2019]: Beck, Pan, Roy, et al. Daily evaluation of 26 precipitation datasets using Stage-IV gauge-radar data for the CONUS. *HESS* 23.
- [de Waal et al. 2025]: de Waal, et al. Evaluation of satellite and reanalysis precipitation products over South Africa. *J. Hydrometeorology* 26(6), doi:10.1175/JHM-D-24-0123.1.
- [Gudmundsson et al. 2012]: Gudmundsson, Bremnes, Haugen, Engen-Skaugen. Downscaling RCM precipitation to the station scale using statistical transformations: a comparison of methods. *HESS* 16.
- [Schmidli et al. 2006]: Schmidli, Frei, Vidale. Downscaling from GCM precipitation: a benchmark for dynamical and statistical downscaling methods. *Int. J. Climatol.* 26.
- [Zhang et al. 2011]: Zhang, Alexander, Hegerl, et al. Indices for monitoring changes in extremes based on daily temperature and precipitation data. *WIREs Clim. Change* 2 (the ETCCDI indices, R1mm).
- [Gupta et al. 2009]: Gupta, Kling, Yilmaz, Martinez. Decomposition of the mean squared error and NSE performance criteria. *J. Hydrol.* 377.
- [Jakeman & Hornberger 1993]: How much complexity is warranted in a rainfall-runoff model? *Water Resour. Res.* 29 (IHACRES).
- [Keller & Bliesner 1990]: *Sprinkle and Trickle Irrigation*. Van Nostrand Reinhold.
- [Knoben et al. 2019]: Knoben, Freer, Woods. Inherent benchmark or not? Comparing NSE and KGE scores. *HESS* 23.
- [Lamb & Beven 1997]: Using interactive recession curve analysis to specify a general catchment storage model. *HESS* 1.
- [Liebe et al. 2005]: Liebe, van de Giesen, Andreini. Estimation of small reservoir storage capacities in a semi-arid environment. *Phys. Chem. Earth* 30.
- [McMillan et al. 2012]: McMillan, Krueger, Freer. Benchmarking observational uncertainties for hydrology: rainfall, river discharge and water quality. *Hydrological Processes* 26 (26).
- [Linsley et al. 1982]: Linsley, Kohler, Paulhus. *Hydrology for Engineers*, 3rd ed. McGraw-Hill.
- [Brune 1953]: Brune. Trap efficiency of reservoirs. *Trans. AGU* 34(3).
- [Maaren & Moolman 1985]: Maaren, Moolman. The effects of farm dams on hydrology. Proc. 2nd South African National Hydrology Symposium, ACRU Report 22, 428–441 (the A = 7.2 C^0.77 relation, as quoted by [Sawunyama 2013]).
- [Mantel & Hughes 2023]: cited by the persona hydrologist review (2026-09-24) for a 3 m median mean depth of SA minor dams; never found, so retired as the unknown-area basis in engine 1.63.0.
- [Msadala et al. 2010]: Msadala, Gibson, Le Roux, Rooseboom, Basson. *Sediment yield prediction for South Africa: 2010 edition*. Water Research Commission.
- [Moriasi et al. 2007]: Model evaluation guidelines for systematic quantification of accuracy in watershed simulations. *Trans. ASABE* 50 (and Moriasi et al. 2015, *Trans. ASABE* 58).
- [Nash & Sutcliffe 1970]: River flow forecasting through conceptual models, part I. *J. Hydrol.* 10.
- [Perrin et al. 2003]: Perrin, Michel, Andréassian. Improvement of a parsimonious model for streamflow simulation (GR4J). *J. Hydrol.* 279.
- [Pushpalatha et al. 2012]: A review of efficiency criteria suitable for evaluating low-flow simulations. *J. Hydrol.* 420–421.
- [Tallaksen 1995]: A review of baseflow recession analysis. *J. Hydrol.* 165.
- [Sawunyama 2013]: Sawunyama. Small farm dam capacity estimations from simple geometric relationships in support of the water use verification process in the Inkomati Water Management Area. IAHS Publ. 362, 57–63.
- [Scott & Smith 1997]: Scott, Smith. Preliminary empirical models to predict reductions in total and low flows resulting from afforestation. *Water SA* 23(2).
- [Teutschbein & Seibert 2012]: Bias correction of regional climate model simulations for hydrological climate-change impact studies: review and evaluation of different methods. *J. Hydrol.* 456–457.
- [Viney & Bates 2004]: Viney, Bates. It never rains on Sunday: the prevalence and implications of untagged multi-day rainfall accumulations in the Australian high quality data set. *Int. J. Climatol.* 24.
- [WR2012]: Bailey & Pitman. *Water Resources of South Africa 2012 Study*. Water Research Commission.

[Allen et al. 1998]: #references
[Beven 2012]: #references
[Dastane 1974]: #references
[Green 1985]: #references
[Gupta et al. 2009]: #references
[Jakeman & Hornberger 1993]: #references
[Keller & Bliesner 1990]: #references
[Knoben et al. 2019]: #references
[Lamb & Beven 1997]: #references
[Liebe et al. 2005]: #references
[Linsley et al. 1982]: #references
[Brune 1953]: #references
[Maaren & Moolman 1985]: #references
[Mantel & Hughes 2023]: #references
[Msadala et al. 2010]: #references
[Moriasi et al. 2007]: #references
[Nash & Sutcliffe 1970]: #references
[Perrin et al. 2003]: #references
[Pushpalatha et al. 2012]: #references
[Tallaksen 1995]: #references
[Sawunyama 2013]: #references
[Scott & Smith 1997]: #references
[Teutschbein & Seibert 2012]: #references
[Viney & Bates 2004]: #references
[WR2012]: #references
