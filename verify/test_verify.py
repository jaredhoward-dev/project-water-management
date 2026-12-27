"""The cross-check's guard (`pnpm test:verify`, CI job `verify`):

- the engine and verify/model.py agree on the example catchments, the probes,
  VERIFY_TEST_RANDOM random networks (default 12; CI runs more) and
  VERIFY_TEST_DENSE dense ones (every phase-2a feature in most; default 12);
- the harness can see each rule it claims to check: every mutant below (a
  one-line change to model.py that breaks one documented rule) must disagree
  with the engine somewhere, or the cases don't exercise that rule;
- the generator stays inside phases 1 and 2a and is a pure function of its seed.

The agreement sweep, the engine runs and the mutants run on VERIFY_WORKERS
processes (default the cores, at most 4); every case is a fixed seed and the
results are merged in case order, so the worker count never changes them.
VERIFY_SHARD=k/K splits the mutants K ways (CI runs K jobs; see shard()).

Run: python3 -u verify/test_verify.py (pnpm test:verify), or
python3 -m unittest discover -s verify
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import diff  # noqa: E402
import generate  # noqa: E402
import model  # noqa: E402
import probes  # noqa: E402

MUTANT_RANDOM = 12
MUTANT_DENSE = 12


def shard() -> tuple[int, int]:
    """VERIFY_SHARD=k/K (default 1/1): CI's verify job runs K of these at once.
    Shard 1 runs the agreement sweep (all of it: its coverage check needs every
    case) and the determinism check; every shard runs every K-th mutant from
    the k-th, each on the same cases, so together they run each mutant once."""
    k, _, n = os.environ.get("VERIFY_SHARD", "1/1").partition("/")
    k, n = int(k), int(n or 1)
    if not 1 <= k <= n:
        raise ValueError(f"VERIFY_SHARD={k}/{n}: want k/K with 1 <= k <= K")
    return k, n


SHARD, SHARDS = shard()

from mutants import MUTANTS  # noqa: E402  (the list lives apart so diff.py can read it without importing this file)


# The coverage counts the agreement sweep must reach (each above 0 in some case): the paths the mutants target.
COVERAGE_KEYS = (
    "zero_run_days_set_aside", "accumulation_windows", "accumulation_readings_set_aside", "accumulation_readings_kept",
    "accumulations_listed", "accumulations_listed_skipped", "keep_dry_days", "keep_dry_doubted_years", "chirps_days", "band_split", "room_bound",
    "multi_site_charge_days", "forecast_tail",
    # Phase 2a.
    "borehole_days", "borehole_to_dam_days", "borehole_annual_cap_days", "depletion_owed_days",
    "cap_bound_days", "full_allocation_units", "floor_days", "object_shortage_days", "offtake_days",
    "offtake_return_days", "user_days", "junior_short_days", "senior_pass_days", "river_pump_days",
    "trigger_hold_days", "curve_days", "release_days", "hands_off_days", "divert_by_month_days", "reach_loss_days", "baseflow_days",
    # Per-unit rain (§2.4h).
    "unit_rule_gauge", "unit_rule_gauge_map", "unit_rule_chirps", "unit_rule_catchment", "unit_clamped",
    "unit_map_all_years", "unit_chirps_bias", "unit_link_days", "unit_catchment_days",
    "unit_chirps_reference", "unit_ref_months_fitted", "unit_ref_not_land",
    # CHIRPS as a unit's driver (engine 1.114.0).
    "unit_choice_bias", "unit_choice_raw", "unit_choice_bias_k",
    # Issue #500's decisions.
    "unit_k_from_map", "unit_chirps_unusable", "unit_forecast_levelled", "unit_forecast_shape_ratio", "unit_gauge_set_aside",
    "unit_gauge_windows", "unit_ref_days_checked_out", "unit_ref_window_days_out",
    # Rainfall stations (§2.4i).
    *model.STATION_DIAG,
    # Calibration zones (§2.10n).
    "zone_units",
    # Phase 2b: the daily A-pan record (§2.3a).
    "apan_daily_days",
    # Dated demand factors (§2.3 item 4a).
    "demand_window_days",
    # Land cover (§2.5a).
    "land_cover_units", "land_cover_scaled", "land_cover_above_q",
    # Development during the run (§2.7g).
    "dev_dams", "dev_no_capacity_days", "dev_shrink_spill_days", "abstraction_from_units",
    # Splits between destinations and a maximum or a formula by month (§2.6, §2.6a, engine >= 1.114.0).
    "split_days", "formula_month_days", "maximum_month_days",
    # CHIRPS fit ranges (§2.4b).
    "chirps_fit_ranges", "chirps_fit_range_pooled_months", "chirps_fit_range_record_months", "chirps_fit_outside_range_days",
    # Rain-source periods (§2.4e), fixed factors.
    "rain_source_periods", "rain_source_series_days", "rain_source_gap_days",
    # §2.4e 'fit': months with a fitted factor, and without one (probes rain-source-fit*).
    "rain_source_fitted_months", "rain_source_unfitted_months",
)


# One mutant's model module (diff.build_mutant, which the self-test's worker
# processes call).
mutant = diff.build_mutant


class CrossCheck(unittest.TestCase):
    tmp: tempfile.TemporaryDirectory
    cases: list
    seed: int

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(prefix="verify-test-")
        n = int(os.environ.get("VERIFY_TEST_RANDOM", "12"))
        nd = int(os.environ.get("VERIFY_TEST_DENSE", "12"))
        cls.seed = int(os.environ.get("VERIFY_SEED", "1"))
        if SHARD != 1:
            # Only the mutants run here, on the first MUTANT_RANDOM and MUTANT_DENSE networks.
            n, nd = MUTANT_RANDOM, MUTANT_DENSE
        # VERIFY_WORKERS processes (default the cores, at most 4): the results never depend on it.
        cls.workers = diff.default_workers()
        t0 = time.monotonic()
        cls.cases = diff.build_cases(
            Path(cls.tmp.name), max(n, MUTANT_RANDOM), cls.seed, True, max(nd, MUTANT_DENSE), cls.workers
        )
        print(f"verify: engine ran {len(cls.cases)} cases on {cls.workers} worker(s), {time.monotonic() - t0:.0f}s", flush=True)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_engine_and_python_agree(self):
        if SHARD != 1:
            self.skipTest(f"the agreement sweep runs in shard 1/{SHARDS}")
        r = diff.evaluate(self.cases, model, workers=self.workers, progress=diff.Progress("agreement", self.cases))
        self.assertEqual(r["failures"], [], "\n".join(r["failures"][:20]))
        # (That every named regression network is one of the cases: Structure.test_named_regressions, no engine run.)
        # The cases reach the paths the mutants target.
        cov = r["coverage"]
        for k in COVERAGE_KEYS:
            self.assertGreater(cov[k][0], 0, f"no case exercises {k}")

    def test_every_mutant_is_caught(self):
        # The examples, the probes and the first MUTANT_RANDOM random and
        # MUTANT_DENSE dense cases: a larger VERIFY_TEST_RANDOM or
        # VERIFY_TEST_DENSE widens the agreement test, not this one.
        # (The named regression networks, diff.REGRESSIONS, are the agreement test's only.)
        cases = [c for c in self.cases if diff.is_mutant_case(c[0], self.seed, MUTANT_RANDOM, MUTANT_DENSE)]
        mine = MUTANTS[SHARD - 1 :: SHARDS]
        edit_lists = [[tuple(edits)] if isinstance(edits[0], str) else list(edits) for _, *edits in mine]
        t0 = time.monotonic()
        seen = {"caught": 0}
        label = f"mutants (shard {SHARD}/{SHARDS})" if SHARDS > 1 else "mutants"

        def progress(i, caught):
            seen["caught"] += 1 if caught else 0
            if (i + 1) % 25 == 0 or i + 1 == len(mine):
                s_ = int(time.monotonic() - t0)
                print(f"{label}: {i + 1}/{len(mine)} run, {seen['caught']} caught, {s_ // 60}m{s_ % 60:02d}s", flush=True)

        results = diff.mutants_caught(cases, edit_lists, self.workers, progress)
        for (what, *_), (error, failures) in zip(mine, results):
            with self.subTest(what):
                if error:
                    raise AssertionError(error)
                self.assertNotEqual(failures, [], f"the cases don't see: {what}")


    def test_workers_do_not_change_the_result(self):
        if SHARD != 1:
            self.skipTest(f"runs in shard 1/{SHARDS}")
        # A few cases of each kind, on one process and on two: the same failures, columns and coverage.
        cases = [c for c in self.cases if c[0].startswith(("probe-unit-rain", "random-", "dense-"))]
        cases = [c for c in cases if not c[0][-1:].isdigit() or int(c[0].rsplit("-", 1)[1]) < self.seed + 3]
        runs = []
        for w in (1, 2):
            notes: list[str] = []
            runs.append(diff.evaluate(cases, model, notes, workers=w) | {"notes": notes})
        self.assertGreater(len(cases), 6)
        self.assertEqual(runs[0], runs[1])
        edits = [[tuple(m[1:])] for m in MUTANTS[:4] if isinstance(m[1], str)]
        self.assertEqual(diff.mutants_caught(cases, edits, 1), diff.mutants_caught(cases, edits, 2))


def input_hash(doc: dict) -> str:
    """A kept input's content, whatever its file's spacing, key order or line ends."""
    return hashlib.sha256(json.dumps(doc, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


# What each named regression's kept input (verify/regressions/) is: its content hash and the Structure
# method that asserts the shape it exists to pin. A new entry in diff.REGRESSIONS needs both.
REGRESSION_SHAPES: dict[tuple[str, int], tuple[str, str]] = {
    ("dense", 3021): ("c3374b701ac6fcca856169b354a4e67a3d95e9a615a875cf5f7443c8b4facf5f", "shape_dense_3021"),
    ("dense", 144): ("ecfe8509e4d5a54475ba21e955ffb8d182300cbbf8a21a4d70fa1235d8c775be", "shape_dense_144"),
}


class Structure(unittest.TestCase):
    """What the sweep and the self-test are built from, checked without an
    engine run (seconds): `python3 -m unittest test_verify.Structure` from verify/."""

    def test_named_regressions(self):
        # Every named regression network is one of the cases build_cases makes, under its name, whatever the
        # sweep's seeds; its input is the kept file (the network its seed drew when it was found, which a later
        # generator feature may no longer draw), in scope, and the mutants leave it out.
        cases = dict(diff.regression_inputs())
        self.assertEqual(len(cases), len(diff.REGRESSIONS), "a named regression is listed twice")
        for kind, k, what in diff.REGRESSIONS:
            name = f"regress-{kind}-{k}"
            self.assertIn(kind, ("random", "dense"), what)
            self.assertIsInstance(k, int, what)
            self.assertTrue(what.strip(), name)
            self.assertIn(name, cases, what)
            # The case is the kept file, not whatever the seed draws today.
            self.assertTrue(diff.regression_file(kind, k).is_file(), name)
            self.assertIn((kind, k), REGRESSION_SHAPES, f"{name}: no shape and hash in REGRESSION_SHAPES, so nothing says what its kept input is for")
            self.assertEqual(model.unsupported(cases[name]), [], name)
            self.assertFalse(diff.is_mutant_case(name, 1, 10**9, 10**9), name)
            # `--probes` filters them by name; '' keeps none.
            self.assertEqual([n for n, _ in diff.regression_inputs([name])], [name])
        self.assertEqual(diff.regression_inputs([]), [])
        # No kept file without its entry.
        kept = sorted(f.name for f in diff.regression_file("dense", 0).parent.glob("*.json"))
        self.assertEqual(kept, sorted(f"{kind}-{k}.json" for kind, k, _ in diff.REGRESSIONS))

    def test_named_regressions_keep_their_shape(self):
        # A kept input is the network its seed drew when the disagreement was found (README § Running it,
        # Named regression networks). What each one is for is read here from the file and from model.py's
        # own run of it (no engine run; under a second), so a file that was regenerated, or edited until it
        # no longer reaches the rule it pinned, fails here and not nowhere.
        self.assertEqual(sorted(REGRESSION_SHAPES), sorted((kind, k) for kind, k, _ in diff.REGRESSIONS))
        for (kind, k), (digest, shape) in REGRESSION_SHAPES.items():
            with self.subTest(f"regress-{kind}-{k}"):
                doc = json.loads(diff.regression_file(kind, k).read_text())
                getattr(self, shape)(doc, model.run(doc))
                # The shape holds, so the hash is only a tripwire for any other change to the file.
                self.assertEqual(
                    input_hash(doc),
                    digest,
                    f"regressions/{kind}-{k}.json is not the input that was kept. If it was regenerated from its seed by "
                    "accident, restore it from git (the generator no longer draws the network the seed drew when it was found). "
                    "If the change is meant, check that the shape asserted above still says what the case pins "
                    "(README § Findings), and update the hash in REGRESSION_SHAPES.",
                )

    def shape_dense_3021(self, doc, out):
        # README § Findings, "The summary's limitBound summed the year's use again": one farm uses up its
        # surface volume, to the last bit, and then goes short on each of 179 days, every one a volume day.
        self.assertFalse(doc["settings"].get("rainSource"), "the network as found has no rain-source period (today's seed draws a fitted one, and 171 days)")
        self.assertEqual(doc["settings"]["allocationMode"], "cap")
        farms = [n for n in doc["model"]["nodes"] if n["kind"] == "farm"]
        self.assertEqual(len(farms), 1)
        volumes = [a for a in doc["model"]["allocations"] if a["nodeId"] == farms[0]["id"] and a["waterSource"] == "surface" and a["volumeM3PerYear"]]
        self.assertEqual(len(volumes), 1, "the farm's one surface volume")
        summary = out["summary"][(farms[0]["id"], "surface")]
        used_up = {r["waterYear"]: r for r in summary["capReached"] if r["usedM3"] == r["budgetM3"] == volumes[0]["volumeM3PerYear"]}
        bound = {r["waterYear"]: r for r in summary["limitBound"]}
        self.assertIn(2001, used_up, "the year's volume is used up exactly (the engine's second sum came 2.4e-9 m³ short of it)")
        self.assertEqual({k_: v for k_, v in bound[2001].items() if k_ != "waterYear"}, {"days": 179, "volumeDays": 179, "rateDays": 0, "monthsDays": 0})

    def shape_dense_144(self, doc, out):
        # README § Findings, "The run window under a period": the gauge's record ends inside the second
        # rain-source period (given factors, not a fitted one), two days past the forecast and months past
        # the alternative series, so its last two readings must not hold the run's window.
        periods = doc["settings"]["rainSource"]
        self.assertEqual(len(periods), 2)
        for p in periods:
            self.assertIsInstance(p["factors"], list, "the network as found has given factors (today's seed draws its second period fitted)")
            self.assertNotIn("fitReference", p)
        second = periods[1]
        self.assertGreater(second["start"], periods[0]["end"])

        def last_reading(key):
            sr = doc["series"][key]
            start = model.iso_to_ord(sr["startDate"])
            return max(start + i for i, v in enumerate(sr["values"]) if model.valid(v))

        gauge, alt, forecast = last_reading("rain_catchment_mm"), last_reading(second["series"]), last_reading("rain_forecast_mm")
        start, end = model.iso_to_ord(second["start"]), model.iso_to_ord(second["end"])
        self.assertTrue(start <= alt < forecast < gauge < end, "alternative series, then forecast, then gauge, all ending inside the period")
        self.assertEqual(gauge - forecast, 2, "the two days that hold only gauge readings the period never uses")
        self.assertIsNone(doc["settings"].get("simulationEnd"), "nothing but the rain ends the run")
        self.assertEqual(out["endDate"], model.ord_to_iso(forecast))
        self.assertEqual((model.ord_to_iso(gauge), out["endDate"]), ("2006-05-27", "2006-05-25"))

    def test_mutant_cases(self):
        # The examples, the probes and the first networks of each kind from the seed.
        want = {"sandspruit": True, "probe-apan-daily": True, "random-12": True, "random-13": False, "dense-1": True, "dense-13": False}
        self.assertEqual({n: diff.is_mutant_case(n, 1, 12, 12) for n in want}, want)
        self.assertTrue(diff.is_mutant_case("random-1011", 1000, 12, 12))
        self.assertFalse(diff.is_mutant_case("random-1012", 1000, 12, 12))

    def test_mutants_apply(self):
        # Each mutant has a description of its own and edits that each match model.py exactly once, in order
        # (build_mutant would say so only when the self-test reaches it), and changes the source.
        src = (HERE / "model.py").read_text()
        seen = set()
        for what, *edits in MUTANTS:
            self.assertNotIn(what, seen, "two mutants share a description")
            seen.add(what)
            out = src
            for old, new in ([tuple(edits)] if isinstance(edits[0], str) else edits):
                self.assertEqual(out.count(old), 1, f"{what}: {old!r}")
                out = out.replace(old, new)
            self.assertNotEqual(out, src, what)

    def test_coverage_keys_are_counted(self):
        # Every coverage count the sweep asserts is one model.py writes (a renamed count would only fail in the sweep).
        src = (HERE / "model.py").read_text()
        self.assertEqual(len(set(COVERAGE_KEYS)), len(COVERAGE_KEYS))
        for k in COVERAGE_KEYS:
            self.assertTrue(f'"{k}"' in src or f"{k}=" in src, k)

    def test_probe_names(self):
        # A probe's name never looks like a network's or a named regression's (build_cases names them probe-<name>).
        for name, doc in diff.probes.PROBES.items():
            self.assertFalse(name.startswith(("random-", "dense-", "regress-")), name)
            self.assertEqual(model.unsupported(doc), [], name)


class Generator(unittest.TestCase):
    def test_rain_source_periods_are_in_scope(self):
        # §2.4e with fixed factors is modelled (phase 2b); the rest of it is refused by name, and the generator
        # draws only the modelled part.
        prov = {"source": "s", "fittedFrom": "2001-01-01", "fittedTo": "2002-01-01", "method": "m"}
        p = {"start": "2010-01-01", "end": "2010-12-31", "series": "rain_catchment_alt_mm", "factors": [1] * 12, "provenance": prov, "reason": "invented"}

        def of(*periods, **doc):
            return model.unsupported({"settings": {"rainSource": list(periods), **doc.pop("settings", {})}, "model": {}, **doc})

        self.assertEqual(of(p), [])
        self.assertEqual(of(p, {**p, "start": "2011-01-01", "end": "2011-03-01"}), [])
        # 'fit' with the fitReference api.md describes is modelled (probes rain-source-fit*); the generator doesn't draw it.
        fit = {k: v for k, v in p.items() if k != "provenance"} | {"factors": "fit", "fitReference": {"series": "rain_chirps_mm", "fromWaterYear": 2001, "toWaterYear": 2005}}
        self.assertEqual(of(fit), [])
        self.assertEqual(of({**fit, "fitReference": {**fit["fitReference"], "series": "rain_reanalysis_mm"}}), [])
        self.assertEqual(of({**fit, "fitReference": {**fit["fitReference"], "toWaterYear": 2001}}), [])
        bad_ref = ["rain-source periods the API would refuse (fitReference)"]
        for fr in (
            None, [], "rain_chirps_mm", {}, {**fit["fitReference"], "series": "rain_catchment_mm"}, {**fit["fitReference"], "note": 1},
            {**fit["fitReference"], "fromWaterYear": 2006}, {**fit["fitReference"], "fromWaterYear": 1799}, {**fit["fitReference"], "toWaterYear": 2201},
            {**fit["fitReference"], "fromWaterYear": 2001.5}, {**fit["fitReference"], "toWaterYear": True}, {"series": "rain_chirps_mm", "fromWaterYear": 2001},
        ):
            self.assertEqual(of({**fit, "fitReference": fr}), bad_ref, repr(fr))
        self.assertEqual(of({k: v for k, v in fit.items() if k != "fitReference"}), bad_ref)
        self.assertEqual(of({**p, "fitReference": fit["fitReference"]}), bad_ref)  # fixed factors with a fit's reference
        # A fitted period with a provenance is modelled as §2.4e states it: dropped, the others kept (probe
        # rain-source-fit-provenance). A null provenance is one too (the key is there).
        self.assertEqual(of({**fit, "provenance": prov}), [])
        later = {**fit, "start": "2011-01-01", "end": "2011-03-01"}
        self.assertEqual(model.rain_source_kept({"rainSource": [{**fit, "provenance": prov}, p, {**later, "provenance": None}, later]}), [p, later])
        self.assertEqual(model.rain_source_kept({}), [])
        self.assertEqual(of({**fit, "gaugeInChirps": True}), ["rain-source periods whose gauge reports to CHIRPS"])
        self.assertEqual(of({**fit, "fallback": {"series": "rain_reanalysis_mm", "fromWaterYear": 2001, "toWaterYear": 2005}}), ["rain-source periods with a named reanalysis fallback"])
        self.assertEqual(of({**fit, "quantileMap": {"fromWaterYear": 2001, "toWaterYear": 2005, "wetDayMm": 1}}), ["rain-source periods with a quantile map"])
        self.assertEqual(of({**p, "fallback": {"series": "rain_reanalysis_mm", "fromWaterYear": 2001, "toWaterYear": 2005}}), ["rain-source periods with a named reanalysis fallback"])
        self.assertEqual(of({**p, "quantileMap": {"fromWaterYear": 2001, "toWaterYear": 2005, "wetDayMm": 1}}), ["rain-source periods with a quantile map"])
        self.assertEqual(of({**p, "gaugeInChirps": True}), ["rain-source periods whose gauge reports to CHIRPS"])
        refuse = ["rain-source periods the API would refuse"]
        self.assertEqual(of(p, {**p, "start": "2010-12-31", "end": "2011-03-01"}), refuse)  # overlapping
        self.assertEqual(of({**p, "end": "2009-12-31"}), refuse)
        self.assertEqual(of({**p, "factors": [1] * 11}), refuse)
        self.assertEqual(of({**p, "factors": [1] * 11 + [4.5]}), refuse)
        self.assertEqual(of({**p, "factors": [1] * 11 + [0.2]}), refuse)
        self.assertEqual(of({**p, "reason": " "}), refuse)
        self.assertEqual(of({**p, "series": "rain_chirps_mm"}), refuse)
        self.assertEqual(of({**p, "start": "2010-13-01"}), refuse)
        self.assertEqual(of(7), refuse)
        # A key that is there counts whatever its value: the API documents each as absent or an object.
        self.assertEqual(of({**p, "fitReference": None}), bad_ref)
        self.assertEqual(of({**p, "fallback": None}), ["rain-source periods with a named reanalysis fallback"])
        self.assertEqual(of({**p, "quantileMap": None}), ["rain-source periods with a quantile map"])
        self.assertEqual(of({**p, "gaugeInChirps": False}), [])
        for v in (0, 1, None, "", "true"):
            self.assertEqual(of({**p, "gaugeInChirps": v}), ["rain-source periods the API would refuse (gaugeInChirps not a boolean)"], repr(v))
        self.assertEqual(of({**p, "note": "invented"}), ["rain-source periods the API would refuse (an unknown key)"])
        bad_prov = ["rain-source periods the API would refuse (provenance)"]
        for pv in (
            None, [], "invented", {}, {**prov, "by": "invented"}, {k: v for k, v in prov.items() if k != "method"},
            {**prov, "source": ""}, {**prov, "source": 7}, {**prov, "method": "x" * 201}, {**prov, "source": " s "},
            {**prov, "fittedFrom": "2001-13-01"}, {**prov, "fittedTo": 2002}, {**prov, "fittedFrom": "2003-01-01"},
        ):
            self.assertEqual(of({**p, "provenance": pv}), bad_prov, repr(pv))
        self.assertEqual(of({k: v for k, v in p.items() if k != "provenance"}), bad_prov)
        self.assertEqual(of({**p, "provenance": {**prov, "method": "x" * 200, "fittedTo": prov["fittedFrom"]}}), [])

        def year(k):
            return {**p, "start": f"{1900 + k}-01-01", "end": f"{1900 + k}-12-31"}

        self.assertEqual(of(*[year(k) for k in range(100)]), [])
        self.assertEqual(of(*[year(k) for k in range(101)]), ["rain-source periods the API would refuse (more than 100)"])
        self.assertEqual(of(p, settings={"rainStations": {"catchment": {"stationId": "a"}}}), ["rain-source periods under the catchment's rainfall station"])
        self.assertEqual(of(p, stations={"a": {"isCatchmentGauge": True}}), ["rain-source periods with a rainfall station that is the catchment gauge"])
        self.assertEqual(of(p, stations={"a": {"isCatchmentGauge": False}}), [])
        self.assertEqual(of(p, scenarioOps=[{"op": "climate.delta"}]), ["rain-source periods under a scenario op"])
        self.assertEqual(model.rain_source_periods({"rainSource": [{**p, "factors": list(range(1, 13))}]})[0][2][1:], [4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0, 11.0, 12.0, 1.0, 2.0, 3.0])
        # Beside a gauge MAP (§2.4h rule 2) or a reference gauge, periods are modelled (probes rain-source-gauge-map and
        # rain-source-reference), and the generator draws them together (test_rain_source_cases_drawn).
        self.assertEqual(of(p, settings={"unitRain": {"mode": "perUnit", "gaugeMapMm": 600, "gaugeMapSource": "invented"}}), [])
        self.assertEqual(of(p, settings={"unitRain": {"mode": "perUnit", "reference": {"gauge": "rain_catchment_mm", "unitId": "u"}}}), [])
        self.assertEqual(of(p, settings={"unitRain": {"mode": "perUnit", "gaugeMapMm": 600}}), ["a gauge MAP without its source (unitRain.gaugeMapMm without gaugeMapSource)"])
        self.assertEqual(of(p, settings={"unitRain": {"mode": "perUnit"}}), [])
        for dense in (False, True):
            docs = [generate.random_input(seed, dense) for seed in range(1, 101)]
            n = sum(1 for d in docs if d["settings"].get("rainSource"))
            self.assertGreater(n, 0)
            print(f"rain-source periods in {n} of 100 {'dense' if dense else 'random'} networks")
            for d in docs:
                self.assertEqual("rain_catchment_alt_mm" in d["series"], bool(d["settings"].get("rainSource")))

        # A dropped period's span is no period's (probe rain-source-over-dropped): a period listed after it, or
        # before it, may lie over it, and it is dropped whatever it lies over. Two kept periods still may not overlap.
        over = {**p, "start": "2010-06-01", "end": "2010-08-31"}
        dropped = {**fit, "provenance": prov}
        self.assertEqual(of(dropped, over), [])
        self.assertEqual(of(over, dropped), [])
        self.assertEqual(of(dropped, {**fit, "provenance": None}), [])
        self.assertEqual(of(dropped, over, p), refuse)
        self.assertEqual(of(fit, over), refuse)
        self.assertEqual(of({**dropped, "end": "2009-12-31"}, over), refuse)  # a dropped period is still read for its shape

    def test_dated_accumulation_lists_in_scope(self):
        # §2.4c-d: the four dated lists are modelled (probes keep-readings-*, dated-*). A list of a shape the text
        # doesn't describe is refused by its own name, and so is a listed window with no reading to spread.
        rain = {"rain_catchment_mm": {"startDate": "2020-01-01", "values": [None, None, None, None, 30.0]}}

        def of(**zr):
            return model.unsupported({"settings": {"zeroRainRuns": zr}, "model": {}, "series": rain})

        day = {"start": "2020-01-05", "end": "2020-01-05", "reason": "invented"}
        names = {"keepDry": "keep-dry periods", "missing": "missing periods", "keepReadings": "kept readings", "addAccumulations": "listed accumulations"}
        for key, name in names.items():
            self.assertEqual(of(**{key: [day, {"waterYear": 2019, "reason": "invented"}]}), [], key)
            self.assertEqual(of(**{key: []}), [], key)
            for bad in (None, {}, [7], [{**day, "reason": " "}], [{"start": "2020-01-05", "end": "2020-01-05"}], [{**day, "end": "2020-01-04"}],
                        [{**day, "start": "2020-13-01"}], [{"waterYear": "2019", "reason": "invented"}], [{**day, "waterYear": 2019}]):
                got = of(**{key: bad})
                self.assertEqual(len(got), 1, (key, bad))
                self.assertTrue(got[0].startswith(name), (key, got))
        self.assertEqual(of(addAccumulations=[{**day, "start": "2020-01-01", "end": "2020-01-04"}]), ["listed accumulations with no catchment reading in them"])
        # A period is a date range, inclusive, or a water year, October to September.
        self.assertEqual(model.days_of([day, {"waterYear": 2019, "reason": "invented"}]) & {model.iso_to_ord("2020-01-05"), model.iso_to_ord("2019-10-01"), model.iso_to_ord("2020-09-30"), model.iso_to_ord("2020-10-01")},
                         {model.iso_to_ord("2020-01-05"), model.iso_to_ord("2019-10-01"), model.iso_to_ord("2020-09-30")})

    def test_doubted_keep_dry_years(self):
        # §2.4b *Keep-dry guard*: "the water years of the kept days are left out of the fit whole", a year whose kept
        # days have no CHIRPS included. runModel leaves that year in (README.md § Findings, open), so no probe can
        # hold this: the model keeps the documentation's reading here.
        doc = probes.dated_lists("keep-dry-doubted-two-years")
        ch = doc["series"]["rain_chirps_mm"]
        for o in range(model.iso_to_ord("2014-08-01"), model.iso_to_ord("2014-10-01")):
            ch["values"][o - model.iso_to_ord(ch["startDate"])] = None
        self.assertEqual(model.prepare_rain(model.merge_settings(doc["settings"]), doc["series"])["diag"]["keep_dry_doubted_years"], 2)

    def test_kept_readings_drawn(self):
        # The generator plants an accumulation the check can detect and keeps its reading in some networks
        # (add_keep_readings): the kept period is one §2.4d describes, holds the planted reading (20 mm or more
        # after at least three blank days), and both a kept reading and a window left to the run are drawn.
        for dense in (False, True):
            kept = windows = 0
            for seed in range(1, 201):
                d = generate.random_input(seed, dense)
                zr = d["settings"]["zeroRainRuns"]
                self.assertEqual((zr["keepDry"], zr["addAccumulations"]), ([], []), seed)
                if zr["keepReadings"]:
                    self.assertTrue(model.dated_periods_ok(zr["keepReadings"]), seed)
                    c = model.Series(d["series"]["rain_catchment_mm"])
                    held = [o for o in model.days_of(zr["keepReadings"]) if (c.get(o) or 0) >= 20 and all(c.get(o - j) is None for j in (1, 2, 3))]
                    self.assertTrue(held, seed)
                if "rain_catchment_mm" in d["series"]:
                    diag = model.prepare_rain(model.merge_settings(d["settings"]), d["series"])["diag"]
                    kept += diag["accumulation_readings_kept"] > 0
                    windows += diag["accumulation_windows"] > 0
            print(f"kept readings in {kept} of 200 {'dense' if dense else 'random'} networks, a window left to the run in {windows}")
            self.assertGreater(kept, 0)
            self.assertGreater(windows, 0)

    def test_rain_source_cases_drawn(self):
        # The generator draws the rest of §2.4e that model.py runs: fitted periods (on CHIRPS and on the reanalysis
        # series), and periods beside a gauge MAP and beside a reference gauge. It never draws what
        # rain_source_unsupported refuses by name.
        for dense in (False, True):
            seen = {"fixed": 0, "fit": 0, "fit on rain_chirps_mm": 0, "fit on rain_reanalysis_mm": 0, "gauge MAP": 0, "reference": 0, "fixed and fit": 0}
            for seed in range(1, 201):
                d = generate.random_input(seed, dense)
                s, series = d["settings"], d["series"]
                periods = s.get("rainSource") or []
                fits = [p for p in periods if p["factors"] == "fit"]
                # The reanalysis series is there only as a fitted period's reference.
                self.assertEqual("rain_reanalysis_mm" in series, any(p["fitReference"]["series"] == "rain_reanalysis_mm" for p in fits), seed)
                if not periods:
                    continue
                self.assertEqual(model.rain_source_unsupported(d), [], seed)
                self.assertFalse(((s.get("rainStations") or {}).get("catchment") or {}).get("stationId"), seed)
                self.assertFalse(any(v.get("isCatchmentGauge") for v in (d.get("stations") or {}).values()), seed)
                spans = sorted((p["start"], p["end"]) for p in periods)
                self.assertTrue(all(a <= b for a, b in spans) and all(x[1] < y[0] for x, y in zip(spans, spans[1:])), seed)
                for p in periods:
                    self.assertFalse({"fallback", "quantileMap", "gaugeInChirps"} & set(p), seed)
                    if p["factors"] == "fit":
                        # api.md: a fitted period carries its fitReference and no provenance.
                        self.assertEqual(sorted(p), ["end", "factors", "fitReference", "reason", "series", "start"], seed)
                        self.assertTrue(model.rain_source_fit_reference_ok(p["fitReference"]), seed)
                        self.assertIn(p["fitReference"]["series"], series, seed)
                        seen["fit on " + p["fitReference"]["series"]] += 1
                    else:
                        self.assertEqual(sorted(p), ["end", "factors", "provenance", "reason", "series", "start"], seed)
                ur = s.get("unitRain") or {}
                seen["fit"] += bool(fits)
                seen["fixed"] += len(fits) < len(periods)
                seen["fixed and fit"] += 0 < len(fits) < len(periods)
                seen["gauge MAP"] += ur.get("gaugeMapMm") is not None
                seen["reference"] += bool(ur.get("reference"))
            print(f"rain-source cases in 200 {'dense' if dense else 'random'} networks: {seen}")
            for what, n in seen.items():
                self.assertGreater(n, 0, f"{what} ({'dense' if dense else 'random'})")
        # The fitted periods come from a stream of their own: without it the first stream draws the same alternative
        # gauge and only fixed factors, so a network whose periods all stay fixed is the one that stream alone drew.
        start, days, fitted = generate.dt.date(2010, 10, 1), 1500, 0
        for k in range(1, 41):
            def draw(fit_rng):
                doc = {"settings": {}, "series": {"rain_catchment_mm": {"startDate": start.isoformat(), "values": [1.0] * days}}}
                generate.add_rain_source_periods(generate.random.Random(k), doc, start, days, True, fit_rng)
                return doc
            plain, both = draw(None), draw(generate.random.Random(k + 1000))
            self.assertEqual(plain["series"].get("rain_catchment_alt_mm"), both["series"].get("rain_catchment_alt_mm"), k)
            ps, pb = plain["settings"].get("rainSource") or [], both["settings"].get("rainSource") or []
            self.assertTrue(all(isinstance(p["factors"], list) and "provenance" in p for p in ps), k)
            if any(p["factors"] == "fit" for p in pb):
                fitted += 1
                # No CHIRPS in this input, so the reference is the reanalysis series, drawn with it.
                self.assertIn("rain_reanalysis_mm", both["series"], k)
            else:
                self.assertEqual(plain, both, k)
        self.assertGreater(fitted, 0)

    def test_in_scope_and_seeded(self):
        for seed in range(1, 200):
            for dense in (False, True):
                doc = generate.random_input(seed, dense)
                self.assertEqual(model.unsupported(doc), [], f"seed {seed}")
        self.assertEqual(json.dumps(generate.random_input(7)), json.dumps(generate.random_input(7)))
        self.assertEqual(json.dumps(generate.random_input(7, True)), json.dumps(generate.random_input(7, True)))

    def test_per_unit_rain_is_in_scope(self):
        # model.md §2.4h (issue #482): ported, so a per-unit input is cross-checked, and the generator makes some.
        self.assertEqual(model.unsupported({"settings": {"unitRain": {"mode": "perUnit"}}, "model": {"nodes": []}}), [])
        modes = [(generate.random_input(seed).get("settings", {}).get("unitRain") or {}).get("mode") for seed in range(1, 60)]
        self.assertIn("perUnit", modes)
        self.assertIn("catchment", modes)
        # The outlook's engine-only per-unit inputs stay out, with forecast mode.
        self.assertEqual(model.unsupported({"settings": {"unitRain": {"mode": "perUnit", "pinned": []}}, "model": {}}), [])
        self.assertEqual(len(model.unsupported({"settings": {"unitRain": {"mode": "perUnit", "pinned": [{"nodeId": "u"}]}}, "model": {}})), 1)
        # So do the ensemble's pinned reference factors (§2.4h); a reference itself is in scope.
        self.assertEqual(model.unsupported({"settings": {"unitRain": {"mode": "perUnit", "reference": {"gauge": "rain_catchment_mm", "unitId": "u"}}}, "model": {}}), [])
        self.assertEqual(len(model.unsupported({"settings": {"unitRain": {"mode": "perUnit", "reference": {"gauge": "rain_catchment_mm", "unitId": "u", "pinnedFactors": [1] * 12}}}, "model": {}})), 1)
        self.assertEqual(len(model.unsupported({"settings": {}, "model": {}, "series": {"rain_forecast_mm@u": {"startDate": "2020-01-01", "values": [1]}}})), 1)

    def test_gauge_map_without_its_source_is_refused(self):
        # api.md: unitRain.gaugeMapMm needs gaugeMapSource (1–600 characters). The API refuses it without, and
        # runModel drops the per-unit rain setting with a warning (verify/README.md § Findings), so the harness
        # refuses the input by name instead of comparing it. Every probe and generated network gives the source.
        name = ["a gauge MAP without its source (unitRain.gaugeMapMm without gaugeMapSource)"]

        def of(ur):
            return model.unsupported({"settings": {"unitRain": ur}, "model": {"nodes": []}})

        self.assertEqual(of({"mode": "perUnit", "gaugeMapMm": 600, "gaugeMapSource": "invented"}), [])
        self.assertEqual(of({"mode": "perUnit", "gaugeMapMm": 600, "gaugeMapSource": "x" * 600}), [])
        self.assertEqual(of({"mode": "perUnit"}), [])
        self.assertEqual(of({"mode": "perUnit", "gaugeMapMm": None}), [])
        self.assertEqual(of({"mode": "perUnit", "gaugeMapSource": "invented"}), [])
        self.assertEqual(of({"mode": "perUnit", "gaugeMapMm": 600}), name)
        self.assertEqual(of({"mode": "catchment", "gaugeMapMm": 600}), name)
        for src in (None, "", "   ", 7, ["invented"], "x" * 601):
            self.assertEqual(of({"mode": "perUnit", "gaugeMapMm": 600, "gaugeMapSource": src}), name, repr(src))
        for seed in range(1, 101):
            for dense in (False, True):
                self.assertNotIn(name[0], model.unsupported(generate.random_input(seed, dense)), (seed, dense))

    def test_chirps_fit_ranges_are_in_scope(self):
        # §2.4b *Fit period* is modelled (phase 2b): listed ranges are cross-checked, and the generator makes some.
        rg = [{"fromWaterYear": 2010, "toWaterYear": 2012, "reason": "invented"}]
        self.assertEqual(model.unsupported({"settings": {"chirpsFitPeriod": rg}, "model": {}}), [])
        for dense, least in ((False, 0.15), (True, 0.4)):
            docs = [generate.random_input(seed, dense) for seed in range(1, 101)]
            n = sum(1 for d in docs if isinstance(d["settings"].get("chirpsFitPeriod"), list))
            self.assertGreater(n / len(docs), least)
            for d in docs:
                # Only lists the setting allows: every range drawn is usable.
                fp = d["settings"].get("chirpsFitPeriod")
                if isinstance(fp, list):
                    self.assertEqual(len(model.fit_ranges(d["settings"])), len(fp))

    def test_chirps_fit_ranges_unusable(self):
        # A range that breaks the rules is ignored on its own; with none left, the whole record ('all').
        def rg(a, b, reason="invented"):
            return {"fromWaterYear": a, "toWaterYear": b, "reason": reason}

        def of(*ranges):
            return model.fit_ranges({"chirpsFitPeriod": list(ranges)})

        self.assertIsNone(of())
        self.assertIsNone(of(rg(2012, 2009)))
        self.assertIsNone(of(rg(2009, 2012, "")))
        self.assertIsNone(of(rg(2009, 2012, "  ")))
        self.assertEqual(of(rg(2009, 2012), rg(2012, 2015)), [(2009, 2012)])
        self.assertEqual(of(rg(2012, 2015), rg(2009, 2012)), [(2012, 2015)])
        self.assertEqual(of(rg(2012, 2009), rg(2016, 2019), rg(2009, 2012, "")), [(2016, 2019)])
        self.assertEqual(of(rg(2009, 2009), rg(2010, 2010)), [(2009, 2009), (2010, 2010)])
        # The API's limits (api.md): years 1800–2200, a reason of 1–500 characters trimmed, no other field, 100 ranges.
        self.assertIsNone(of(rg(1700, 1750)))
        self.assertIsNone(of(rg(1799, 1900)))
        self.assertIsNone(of(rg(2009, 2201)))
        self.assertEqual(of(rg(1800, 2200)), [(1800, 2200)])
        self.assertIsNone(of(rg(2009, 2012, "x" * 501)))
        self.assertEqual(of(rg(2009, 2012, "  " + "x" * 500 + "  ")), [(2009, 2012)])
        self.assertIsNone(of(rg(2009, 2012, 7)))
        self.assertIsNone(of({**rg(2009, 2012), "note": "invented"}))
        self.assertIsNone(of(7))
        self.assertIsNone(of(rg(2009.5, 2012)))
        self.assertIsNone(model.fit_ranges({"chirpsFitPeriod": "ranges"}))
        self.assertIsNone(of(*([rg(2012, 2009)] * 100 + [rg(2009, 2012)])))
        self.assertEqual(of(*([rg(2012, 2009)] * 99 + [rg(2009, 2012)])), [(2009, 2012)])
        # The overlap test reads only the usable ranges before it: a refused range holds no year.
        self.assertEqual(of(rg(2009, 2012, ""), rg(2012, 2015)), [(2012, 2015)])

    def test_gap_filling_products_are_refused(self):
        # settings.gapRain (§2.4b *Gap-filling product*) isn't modelled: an input with it is skipped, not compared.
        self.assertEqual(model.unsupported({"settings": {"gapRain": {"product": "era5l", "imergLate": False}}, "model": {}}), ["gap-filling rain products"])
        self.assertEqual(model.unsupported({"settings": {"gapRain": None}, "model": {}}), [])
        for seed in range(1, 200):
            for dense in (False, True):
                self.assertNotIn("gapRain", generate.random_input(seed, dense)["settings"], f"seed {seed}")

    def test_chirps_fit_range_of_a_year(self):
        # The range that holds the year; between two, the nearer, the later on a tie; outside, the first or last.
        ranges = [(2016, 2019), (2009, 2012)]
        want = {2005: 1, 2008: 1, 2009: 1, 2012: 1, 2013: 1, 2014: 0, 2015: 0, 2016: 0, 2019: 0, 2025: 0}
        self.assertEqual({y: model.fit_range_of_year(ranges, y) for y in want}, want)
        self.assertEqual(model.fit_ranges({"chirpsFitPeriod": "all"}), None)
        self.assertEqual(model.fit_ranges({}), None)

    def test_chirps_fit_per_range_factors(self):
        # Water years 2010–2012 at catchment = 2 × CHIRPS, 2013 (outside every range) at 10 ×, 2014–2016 at 0.5 ×,
        # and 60 days of 2017 at 3 ×: each range its own factors, 2013 in no fit, and the range too short for a
        # pooled factor takes the months' factors over the ranges together.
        start = model.iso_to_ord("2010-10-01")
        end = model.iso_to_ord("2017-11-29")
        ratio = {2010: 2, 2011: 2, 2012: 2, 2013: 10, 2014: 0.5, 2015: 0.5, 2016: 0.5, 2017: 3}
        ch = [4.0] * (end - start + 1)
        c = [4.0 * ratio[model.water_year(start + i)] for i in range(len(ch))]
        cs = model.Series({"startDate": "2010-10-01", "values": c})
        hs = model.Series({"startDate": "2010-10-01", "values": ch})
        f = model.fit_chirps_factors(cs, hs, set(), set(), [(2010, 2012), (2014, 2016), (2017, 2017)])
        self.assertEqual(f.at(model.iso_to_ord("2011-01-15")), 2)
        self.assertEqual(f.at(model.iso_to_ord("2013-11-15")), 0.5)  # a year from each range: the later
        self.assertEqual(f.at(model.iso_to_ord("2015-06-15")), 0.5)
        together_oct = (3 * 31 * 8 + 3 * 31 * 2 + 31 * 12) / (7 * 31 * 4)
        self.assertAlmostEqual(f.at(model.iso_to_ord("2017-10-15")), together_oct, places=12)
        self.assertAlmostEqual(f.at(model.iso_to_ord("2030-01-15")), (3 * 31 * 8 + 3 * 31 * 2) / (6 * 31 * 4), places=12)
        whole = model.fit_chirps_factors(cs, hs, set(), set())
        # The whole-record fit has 2013's 10 × in it: seven Januaries, (3 × 2 + 10 + 3 × 0.5) ÷ 7.
        self.assertAlmostEqual(whole.at(model.iso_to_ord("2011-01-15")), 2.5, places=12)

    def test_drought_restrictions_are_in_scope(self):
        # §2.7i is modelled (phase 2b): an input with the rule is cross-checked, not refused.
        self.assertEqual(model.unsupported({"settings": {"droughtRestriction": {"levels": []}}, "model": {}}), [])

    def test_known_differences_name_their_followup(self):
        for key, why in diff.KNOWN_DIFFERENCES.items():
            self.assertIn("followups.md", why, key)


class Gr4jPieces(unittest.TestCase):
    def test_unit_hydrographs(self):
        for x4 in (0.5, 1.0, 1.7, 2.5, 4.0, 10.0):
            uh1, uh2 = model.uh_ordinates(x4)
            self.assertAlmostEqual(sum(uh1), 1.0, places=12)
            self.assertAlmostEqual(sum(uh2), 1.0, places=12)
            self.assertEqual(len(uh1), -(-x4 // 1))
            self.assertTrue(all(v >= 0 for v in uh1 + uh2))

    def test_daily_balance_closes(self):
        g = model.Gr4j(300, 0, 80, 2.2)
        before = g.s + g.r + g.uh_store()
        rain = [0, 30, 5, 0, 0, 60, 2, 0, 0, 0] * 20
        tot_p = tot_aet = tot_q = 0.0
        for p in rain:
            r = g.step(p, 3.0)
            tot_p += p
            tot_aet += r["aet"]
            tot_q += r["q"]
        after = g.s + g.r + g.uh_store()
        self.assertAlmostEqual(tot_p - tot_aet - tot_q, after - before, places=9)


if __name__ == "__main__":
    unittest.main(verbosity=2)
