"""ecmwf_forecast.py: the ECMWF ENS forecast into the copy (issue #604 R4-C). No
network: the fixture opener (ecmwf_fixturehttp.py) serves the committed
synthetic step files, and the structured tests write their own.

    ingest/.venv/bin/python -m unittest test_ecmwf_forecast
"""

import datetime as dt
import json
import os
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE / "fixtures" / "ecmwf"))

import cloudwatch  # noqa: E402
import ecmwf_forecast  # noqa: E402
import ecmwf_fixturehttp  # noqa: E402
import lambda_handler  # noqa: E402
import lease  # noqa: E402
import make_ecmwf_fixtures as fx  # noqa: E402
import manifest  # noqa: E402
import polite  # noqa: E402
import zarrstore  # noqa: E402
from fakes3 import FakeS3  # noqa: E402

TODAY = dt.date(2026, 10, 27)
NOW = "2026-10-27T10:00:00Z"


def client(opener):
    return polite.PoliteClient(min_interval=0.0, opener=opener)


class Context:
    """A Lambda context whose time left drops to `then` seconds once `steps`
    steps were fetched: the probe of the issue's last step, then an index and
    each member's range a step, counted by `asked()` (the job's gates and its
    client's both ask, so asks can't be counted)."""

    def __init__(self, steps: int, asked, then: float = 30.0, first: float = 900.0):
        self.need, self.asked, self.then, self.first = 1 + steps * (1 + fx.FIXTURE_MEMBERS), asked, then, first

    def get_remaining_time_in_millis(self):
        return int((self.first if self.asked() < self.need else self.then) * 1000)


def expected_issue_stats():
    """The committed fixture's statistics, the same in every cell: (stats, days)."""
    m = np.array([[fx.fixture_daily_mm(k, d) for d in range(15)] for k in range(1, fx.FIXTURE_MEMBERS + 1)])
    return np.stack([m.mean(0), np.quantile(m, 0.1, axis=0), np.quantile(m, 0.5, axis=0), np.quantile(m, 0.9, axis=0)])


class Index(unittest.TestCase):
    def setUp(self):
        self.text = (fx.HERE / fx.name(fx.FIXTURE_ISSUE, 48, "index")).read_text()

    def test_tp_fields_only_sorted_by_member(self):
        got = ecmwf_forecast.tp_fields(self.text, fx.FIXTURE_ISSUE, 48)
        self.assertEqual([f.member for f in got], [1, 2, 3, 4])
        recs = [json.loads(line) for line in self.text.splitlines()]
        tp = {int(r["number"]): (r["_offset"], r["_length"]) for r in recs if r["param"] == "tp"}
        self.assertEqual({f.member: (f.offset, f.length) for f in got}, tp)
        self.assertGreater(sum(r["param"] == "2t" for r in recs), 0)  # control: there was something to skip

    def test_ranges_are_the_tp_messages(self):
        blob = (fx.HERE / fx.name(fx.FIXTURE_ISSUE, 48, "grib2")).read_bytes()
        for f in ecmwf_forecast.tp_fields(self.text, fx.FIXTURE_ISSUE, 48):
            msg = blob[f.offset : f.offset + f.length]
            self.assertEqual(msg[:4], b"GRIB")
            self.assertEqual(msg[-4:], b"7777")
            values, _, _ = ecmwf_forecast.decode_field(msg, fx.FIXTURE_ISSUE, 48, f.member)
            self.assertAlmostEqual(float(values[0, 0]), fx.cum_fixture_m(f.member, 48), places=6)

    def test_refuses_another_run_or_step_or_a_member_twice(self):
        with self.assertRaisesRegex(ecmwf_forecast.EcmwfFormatError, "another run or step"):
            ecmwf_forecast.tp_fields(self.text, fx.FIXTURE_ISSUE, 72)
        with self.assertRaisesRegex(ecmwf_forecast.EcmwfFormatError, "another run or step"):
            ecmwf_forecast.tp_fields(self.text, fx.FIXTURE_ISSUE + dt.timedelta(days=1), 48)
        line = next(x for x in self.text.splitlines() if '"tp"' in x)
        with self.assertRaisesRegex(ecmwf_forecast.EcmwfFormatError, "two tp fields"):
            ecmwf_forecast.tp_fields(self.text + line + "\n", fx.FIXTURE_ISSUE, 48)
        with self.assertRaisesRegex(ecmwf_forecast.EcmwfFormatError, "not JSON"):
            ecmwf_forecast.tp_fields("{nope\n", fx.FIXTURE_ISSUE, 48)


class Decode(unittest.TestCase):
    # A regional 0.1 deg grid wider than D1, north first, as a structured field.
    GRID = {"ni": 331, "nj": 291, "lat1": -6.5, "lon1": 9.0, "lat2": -35.5 - 0.5, "lon2": 42.0, "step": 0.1}

    def field(self, fn):
        lats = self.GRID["lat1"] - np.arange(self.GRID["nj"]) * 0.1
        lons = self.GRID["lon1"] + np.arange(self.GRID["ni"]) * 0.1
        return fn(lats[:, None], lons[None, :])

    def test_cells_are_the_corner_mean_at_0_1_deg(self):
        lin = lambda lat, lon: 0.001 * (lat + 40.0) + 0.0005 * lon  # noqa: E731  linear: the corner mean is the centre value
        msg = fx.message(TODAY, 24, 1, self.field(lin), self.GRID)
        values, g, _ = ecmwf_forecast.decode_field(msg, TODAY, 24, 1)
        cells = ecmwf_forecast.region_cells(values, g)
        self.assertEqual(cells.shape, (ecmwf_forecast.ROWS, ecmwf_forecast.COLS))
        # Row 0 is the south-west cell, centred at -35.45, 10.05; rows grow northwards.
        for r, c in [(0, 0), (0, 309), (274, 0), (274, 309), (137, 155)]:
            lat, lon = ecmwf_forecast.ORIGIN["lat"] + r * 0.1, ecmwf_forecast.ORIGIN["lon"] + c * 0.1
            self.assertAlmostEqual(float(cells[r, c]), lin(lat, lon), places=6, msg=(r, c))

    def test_a_single_wet_point_shares_into_its_four_cells(self):
        def spike(lat, lon):
            return np.where((np.abs(lat + 20.0) < 1e-6) & (np.abs(lon - 25.0) < 1e-6), 0.004, 0.0)

        values, g, _ = ecmwf_forecast.decode_field(fx.message(TODAY, 24, 1, self.field(spike), self.GRID), TODAY, 24, 1)
        cells = ecmwf_forecast.region_cells(values, g)
        # Point (-20.0, 25.0) is the corner of cells rows 154–155, cols 149–150.
        wet = np.argwhere(cells > 0)
        self.assertEqual(sorted(map(tuple, wet)), [(154, 149), (154, 150), (155, 149), (155, 150)])
        self.assertTrue(np.allclose(cells[cells > 0], 0.001, atol=1e-6))

    def test_longitudes_wrap(self):
        g = ecmwf_forecast.LatLonGrid(ni=3600, nj=1801, lat1=90.0, lon1=-180.0, di=0.1, dj=0.1, j_south=False)
        self.assertEqual(g.col(10.0), 1900)
        self.assertEqual(g.row(-35.5), 1255)
        g0 = ecmwf_forecast.LatLonGrid(ni=3600, nj=1801, lat1=90.0, lon1=0.0, di=0.1, dj=0.1, j_south=False)
        self.assertEqual(g0.col(41.0), 410)
        with self.assertRaisesRegex(ecmwf_forecast.EcmwfFormatError, "not a point"):
            ecmwf_forecast.LatLonGrid(ni=1440, nj=721, lat1=90.0, lon1=0.0, di=0.25, dj=0.25, j_south=False).row(-35.4)

    def test_a_grid_that_misses_the_region_fails(self):
        small = {**self.GRID, "lat2": -30.0, "nj": 366 - 300}
        small["nj"] = int(round((small["lat1"] - small["lat2"]) / 0.1)) + 1
        values, g, _ = ecmwf_forecast.decode_field(fx.message(TODAY, 24, 1, 0.0, small), TODAY, 24, 1)
        with self.assertRaisesRegex(ecmwf_forecast.EcmwfFormatError, "outside"):
            ecmwf_forecast.region_cells(values, g)

    def test_refuses_the_wrong_field(self):
        for msg, why in [
            (fx.message(TODAY, 24, 1, 280.0, self.GRID, short="2t"), "holds 2t"),
            (fx.message(TODAY, 48, 1, 0.0, self.GRID), "accumulated over 0-48"),
            (fx.message(TODAY, 24, 2, 0.0, self.GRID), "member 2"),
            (fx.message(TODAY - dt.timedelta(days=1), 24, 1, 0.0, self.GRID), "run"),
        ]:
            with self.subTest(why), self.assertRaisesRegex(ecmwf_forecast.EcmwfFormatError, why):
                ecmwf_forecast.decode_field(msg, TODAY, 24, 1)


class Daily(unittest.TestCase):
    EXACT = np.zeros(1)

    def test_deaccumulates_to_mm(self):
        a = np.array([[[0.001, 0.0]]], dtype=np.float32)
        b = np.array([[[0.0035, 0.0]]], dtype=np.float32)
        self.assertTrue(np.allclose(ecmwf_forecast.daily_mm(None, a, 0, None, self.EXACT), [[[1.0, 0.0]]], atol=1e-4))
        self.assertTrue(np.allclose(ecmwf_forecast.daily_mm(a, b, 1, self.EXACT, self.EXACT), [[[2.5, 0.0]]], atol=1e-4))

    def test_round_off_below_zero_is_zero_and_a_real_drop_fails(self):
        a = np.array([[[0.01]]], dtype=np.float32)
        q = np.array([0.00003])  # each field's quantum, m: a fall of up to 0.06 mm is round-off
        self.assertEqual(float(ecmwf_forecast.daily_mm(a, a - np.float32(0.00005), 3, q, q)[0, 0, 0]), 0.0)
        with self.assertRaisesRegex(ecmwf_forecast.EcmwfFormatError, "falls by 1.000 mm"):
            ecmwf_forecast.daily_mm(a, a - np.float32(0.001), 3, q, q)
        with self.assertRaisesRegex(ecmwf_forecast.EcmwfFormatError, "over 2000"):
            ecmwf_forecast.daily_mm(None, np.array([[[2.5]]], dtype=np.float32), 0, None, self.EXACT)
        with self.assertRaisesRegex(ecmwf_forecast.EcmwfFormatError, "missing"):
            ecmwf_forecast.daily_mm(None, np.array([[[np.nan]]], dtype=np.float32), 0, None, self.EXACT)

    def test_the_allowed_fall_is_each_members_own(self):
        # Member 1 packed coarsely (0.244 mm), member 2 losslessly: the same 0.2 mm fall is round-off for 1 only.
        prev = np.full((2, 1, 1), 0.01, dtype=np.float64)
        cum = prev - 0.0002
        coarse = np.array([0.000244140625, 0.0])
        out = ecmwf_forecast.daily_mm(prev[:1], cum[:1], 1, coarse[:1], coarse[:1])
        self.assertEqual(float(out[0, 0, 0]), 0.0)
        with self.assertRaisesRegex(ecmwf_forecast.EcmwfFormatError, "day 1 falls by 0.200 mm"):
            ecmwf_forecast.daily_mm(prev, cum, 1, coarse, coarse)
        with self.assertRaisesRegex(ecmwf_forecast.EcmwfFormatError, "2 packing quanta for 1 members"):
            ecmwf_forecast.daily_mm(prev[:1], cum[:1], 1, None, coarse)

    def test_twelve_bit_ccsds_fields_deaccumulate(self):
        """Issue #984: the open data packs tp in 12 bits (grid_ccsds) with a
        binary scale per field, so two steps of a dry cell round apart by more
        than the old fixed 0.1 mm. Built as ECMWF packs them: a wet cell sets
        each field's scale, the rest of the globe is a dry cell's slow drizzle."""
        grid = Decode.GRID
        nj, ni = grid["nj"], grid["ni"]
        rng = np.random.default_rng(984)
        drizzle = rng.uniform(0.0, 0.002, size=(nj, ni))  # m by 24 h
        wet = np.zeros((nj, ni))
        wet[0, 0] = 1.0
        f24 = drizzle + 0.29 * wet
        f48 = drizzle * 1.0 + rng.uniform(0.0, 0.00002, size=(nj, ni)) + 0.77 * wet  # dry: almost no rain on day 1
        cums, quanta = [], []
        for step, f in ((24, f24), (48, f48)):
            msg = fx.message(TODAY, step, 1, f, grid, packing=("grid_ccsds", 12))
            values, g, q = ecmwf_forecast.decode_field(msg, TODAY, step, 1)
            cums.append(ecmwf_forecast.region_cells(values, g)[None])
            quanta.append(np.array([q]))
        self.assertEqual(quanta[0][0], 2.0**-13)
        self.assertEqual(quanta[1][0], 2.0**-12)
        raw = (cums[1].astype(np.float64) - cums[0]) * 1000.0
        self.assertLess(float(raw.min()), -0.1, "the fixture must round below the old fixed tolerance")
        day1 = ecmwf_forecast.daily_mm(cums[0], cums[1], 1, quanta[0], quanta[1])
        self.assertGreaterEqual(float(day1.min()), 0.0)
        self.assertLess(float(day1.max()), 0.5)  # the dry region stays dry, to within the round-off

    def test_a_lossless_or_unknown_packing(self):
        get = lambda d: d.__getitem__  # noqa: E731
        self.assertEqual(ecmwf_forecast.packing_quantum_m(get({"packingType": "grid_ieee", "bitsPerValue": 32})), 0.0)
        self.assertEqual(ecmwf_forecast.packing_quantum_m(get({"packingType": "grid_simple", "bitsPerValue": 0})), 0.0)
        self.assertEqual(ecmwf_forecast.packing_quantum_m(get({"packingType": "grid_simple", "bitsPerValue": 16, "binaryScaleFactor": -3, "decimalScaleFactor": 2})), 2.0**-3 / 100)
        with self.assertRaisesRegex(ecmwf_forecast.EcmwfFormatError, "grid_jpeg"):
            ecmwf_forecast.packing_quantum_m(get({"packingType": "grid_jpeg", "bitsPerValue": 12}))

    def test_stats(self):
        members = np.arange(1, 51, dtype=np.float64).reshape(50, 1, 1)
        s = ecmwf_forecast.stats(members)
        self.assertEqual(s.shape, (4, 1, 1))
        self.assertAlmostEqual(float(s[0, 0, 0]), 25.5)
        self.assertAlmostEqual(float(s[1, 0, 0]), np.quantile(np.arange(1, 51), 0.1), places=4)
        self.assertAlmostEqual(float(s[2, 0, 0]), 25.5)
        self.assertAlmostEqual(float(s[3, 0, 0]), np.quantile(np.arange(1, 51), 0.9), places=4)


class Run(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.mirror = zarrstore.LocalMirror(self.root)

    def tearDown(self):
        self.tmp.cleanup()

    def go(self, today=TODAY, opener=None, context=None, metrics=None):
        self.opener = opener or ecmwf_fixturehttp.EcmwfFixtureOpener()
        self.metrics = metrics or cloudwatch.LocalSink()
        return ecmwf_forecast.handle({"product": "ecmwf", "mode": "daily"}, context, mirror=self.mirror, live=False, opener=self.opener, metrics=self.metrics, today=today)

    def test_only_the_step_files_it_writes_count_as_held(self):
        prefix = ecmwf_forecast.work_prefix(TODAY)
        for name in ("step-24.npy", "step-24.quantum.npy", "step-48.npy", "step-48.quantum.npy", "step-24.npy.tmp", "step-x.npy", "step-.npy", "step-25.npy", "step-25.quantum.npy", "notes.json"):
            ecmwf_forecast._put(self.mirror, prefix + name, b"")
        self.assertEqual(ecmwf_forecast._steps_held(self.mirror, TODAY), {24, 48})  # 25 isn't one of STEPS

    def test_round_off_does_not_add_up_to_rain(self):
        """Issue #984: a dry cell whose accumulation rounds up, down, up, …
        by half a quantum. Taking each day from the last step would count
        every rise after a clamped fall as rain; from the highest so far, the
        15 days sum to the highest accumulation (here half a quantum)."""
        q = 2.0**-10  # m, about 1 mm: a late step's quantum
        rows, cols = ecmwf_forecast.ROWS, ecmwf_forecast.COLS
        for d, step in enumerate(ecmwf_forecast.STEPS):
            cum = np.full((2, rows, cols), 0.01 + (q / 2 if d % 2 == 0 else -q / 2), dtype=np.float32)
            ecmwf_forecast._save_step(self.mirror, TODAY, step, cum, np.full(2, q))
        ecmwf_forecast._finish(self.mirror, TODAY, [None] * len(ecmwf_forecast.STEPS), lambda: "2026-12-03T00:00:00Z")
        mean = ecmwf_forecast.read_issue(self.root, TODAY, "mean")
        total = mean.sum(axis=0)
        self.assertTrue(np.allclose(total, (0.01 + q / 2) * 1000.0, atol=1e-3), float(total[0, 0]))
        self.assertTrue(np.allclose(mean[1:], 0.0, atol=1e-4), "no day after the first is rain")

    def test_a_step_saved_without_its_quanta_is_copied_again(self):
        # Work files from before issue #984's fix hold accumulations alone: those steps aren't held.
        prefix = ecmwf_forecast.work_prefix(TODAY)
        for name in ("step-24.npy", "step-24.quantum.npy", "step-48.npy", "step-72.quantum.npy"):
            ecmwf_forecast._put(self.mirror, prefix + name, b"")
        self.assertEqual(ecmwf_forecast._steps_held(self.mirror, TODAY), {24})

    def test_copies_the_issue_whole_with_its_stats_manifest_and_index(self):
        r = self.go()
        self.assertEqual((r["stopped"], r["copied"], r["lagDays"]), ("copied", TODAY.isoformat(), 0))
        # The last step's index first (is the issue out?), then per step its index and one range per member.
        self.assertEqual(r["requests"], 1 + 15 * (1 + fx.FIXTURE_MEMBERS))
        ranged = [h for _, h in self.opener.requests if "Range" in h]
        self.assertEqual(len(ranged), 15 * fx.FIXTURE_MEMBERS)
        got = np.stack([ecmwf_forecast.read_issue(self.root, TODAY, s) for s in ecmwf_forecast.STATS])  # (stats, days, rows, cols)
        want = expected_issue_stats()
        self.assertEqual(got.shape, (4, 15, ecmwf_forecast.ROWS, ecmwf_forecast.COLS))
        for r_, c_ in [(0, 0), (274, 309), (100, 200)]:
            self.assertTrue(np.allclose(got[:, :, r_, c_], want, atol=1e-3), (r_, c_))
        attrs = json.loads((self.root / "ecmwf" / TODAY.isoformat() / "zarr.json").read_text())
        self.assertEqual(attrs["shape"], [4, 15, 275, 310])
        self.assertEqual(attrs["chunk_grid"]["configuration"]["chunk_shape"], [1, 1, 55, 62])
        self.assertEqual(attrs["dimension_names"], ["stat", "day", "lat", "lon"])
        self.assertEqual(attrs["attributes"]["grid"], {"origin": {"lat": -35.45, "lon": 10.05}, "step": 0.1})
        self.assertEqual(attrs["attributes"]["firstDay"], TODAY.isoformat())
        self.assertEqual(attrs["attributes"]["members"], fx.FIXTURE_MEMBERS)
        m = manifest.read(self.mirror, f"ecmwf/{TODAY.isoformat()}")
        self.assertEqual(len(m["files"]), 15)
        self.assertTrue(m["files"][0]["url"].endswith("20261027000000-24h-enfo-ef-sfc.grib2"))
        self.assertEqual(m["files"][3]["valuesSha256"], manifest.values_sha256(got[0, 3:4]))
        self.assertEqual(json.loads((self.root / "ecmwf/index.json").read_text()), {"issues": [TODAY.isoformat()], "archived": []})
        self.assertFalse((self.root / ecmwf_forecast.work_prefix(TODAY)).exists())  # the work is cleared
        self.assertEqual(self.metrics.published, [("ecmwf", 0)])

    def test_a_held_issue_asks_nothing(self):
        self.go()
        r = self.go()
        self.assertEqual((r["stopped"], r["requests"]), ("up_to_date", 0))
        self.assertEqual(self.metrics.published, [("ecmwf", 0)])

    def test_today_not_out_copies_yesterday_and_none_out_publishes_nothing(self):
        r = self.go(opener=ecmwf_fixturehttp.EcmwfFixtureOpener(published_through=TODAY - dt.timedelta(days=1)))
        self.assertEqual((r["copied"], r["lagDays"]), ((TODAY - dt.timedelta(days=1)).isoformat(), 1))
        self.tmp.cleanup()
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.mirror = zarrstore.LocalMirror(self.root)
        r = self.go(opener=ecmwf_fixturehttp.EcmwfFixtureOpener(published_through=TODAY - dt.timedelta(days=5)))
        self.assertEqual((r["stopped"], r["requests"], r["lagDays"]), ("not_published", 4, None))  # each day's probe on both copies (MIRRORS)
        self.assertEqual(self.metrics.published, [])  # nothing held: no value (the alarm treats missing data as breaching)

    def test_a_partial_issue_is_never_listed(self):
        r = self.go(opener=ecmwf_fixturehttp.EcmwfFixtureOpener(missing_steps=(120,)))
        self.assertEqual((r["stopped"], r["copied"], r["stepsDone"]), ("partial", None, 4))
        self.assertIsNone(self.mirror.read_json("ecmwf/index.json"))
        self.assertFalse((self.root / "ecmwf" / TODAY.isoformat()).exists())

    def test_the_budget_stops_a_run_and_the_next_one_resumes(self):
        r1 = self.go(context=Context(6, lambda: len(self.opener.requests)))
        self.assertEqual((r1["stopped"], r1["stepsDone"]), ("deadline", 6))
        self.assertIsNone(r1["copied"])
        r2 = self.go()
        self.assertEqual((r2["stopped"], r2["copied"], r2["stepsDone"]), ("copied", TODAY.isoformat(), 15))
        # Only the 9 steps the first run hadn't done (no publication check: work was held).
        self.assertEqual(r2["requests"], 9 * (1 + fx.FIXTURE_MEMBERS))
        got = ecmwf_forecast.read_issue(self.root, TODAY, "mean")
        self.assertTrue(np.allclose(got[:, 10, 10], expected_issue_stats()[0], atol=1e-3))

    def test_no_time_to_finish_leaves_the_steps_for_the_next_run(self):
        r = self.go(context=Context(15, lambda: len(self.opener.requests)))  # every step, then too little time to write the issue
        self.assertEqual((r["stopped"], r["stepsDone"]), ("deadline", 15))
        r2 = self.go()
        self.assertEqual((r2["stopped"], r2["requests"]), ("copied", 0))

    def test_keeps_seven_and_archives_the_rest_as_their_mean(self):
        for back in range(8, -1, -1):
            self.go(today=TODAY - dt.timedelta(days=back))
        idx = json.loads((self.root / "ecmwf/index.json").read_text())
        self.assertEqual(idx["issues"], [(TODAY - dt.timedelta(days=b)).isoformat() for b in range(7)])
        self.assertEqual(idx["archived"], [(TODAY - dt.timedelta(days=b)).isoformat() for b in (7, 8)])
        old = self.root / "ecmwf" / (TODAY - dt.timedelta(days=8)).isoformat()
        self.assertTrue((old / "c" / "0").exists())
        for i in (1, 2, 3):
            self.assertFalse((old / "c" / str(i)).exists())
        self.assertTrue((self.root / "ecmwf" / TODAY.isoformat() / "c" / "3").exists())  # control: a held issue keeps all four
        self.assertTrue(np.allclose(ecmwf_forecast.read_issue(self.root, (TODAY - dt.timedelta(days=8)).isoformat())[:, 0, 0], expected_issue_stats()[0], atol=1e-3))

    def probe_503(self, times: int):
        """An opener whose publication probe (the last step's index) answers 503 `times` times, as S3 did on 2026-10-27."""
        import urllib.error

        probe = ecmwf_forecast.file_url(TODAY, ecmwf_forecast.STEPS[-1], "index")
        inner = ecmwf_fixturehttp.EcmwfFixtureOpener()
        left = [times]

        def opener(req, timeout=None):
            if req.full_url == probe and left[0] > 0:
                left[0] -= 1
                inner.requests.append((req.full_url, {}))
                raise urllib.error.HTTPError(req.full_url, 503, "Slow Down", ecmwf_fixturehttp._headers({}), None)
            return inner(req, timeout)

        return opener, inner

    def test_a_503_on_the_publication_probe_is_retried_with_backoff(self):
        opener, inner = self.probe_503(2)
        slept: list[float] = []
        r = ecmwf_forecast.handle({"product": "ecmwf", "mode": "daily"}, None, mirror=self.mirror, live=False, opener=opener, metrics=cloudwatch.LocalSink(), today=TODAY, sleep=slept.append)
        self.assertEqual(r["stopped"], "copied")
        self.assertEqual(slept, [30.0, 60.0])  # polite.PoliteClient's default backoff, doubling
        self.assertEqual(r["requests"], 2 + 1 + 15 * (1 + fx.FIXTURE_MEMBERS))

    def copies(self, throttle: tuple[str, ...] = (), missing: dict[str, set[int]] | None = None):
        """An opener over the fixtures where every request to a copy in `throttle`
        answers 503, and the steps `missing` names 404 on that copy (Google's lags
        AWS's by hours, issue #984)."""
        import urllib.error

        inner = ecmwf_fixturehttp.EcmwfFixtureOpener()
        missing = missing or {}

        def opener(req, timeout=None):
            url = req.full_url
            base = next(b for b in ecmwf_forecast.MIRRORS if url.startswith(b + "/"))
            if base in throttle:
                inner.requests.append((url, {}))
                raise urllib.error.HTTPError(url, 503, "Slow Down", ecmwf_fixturehttp._headers({}), None)
            if any(f"000000-{s}h-" in url for s in missing.get(base, ())):
                inner.requests.append((url, {}))
                raise urllib.error.HTTPError(url, 404, "Not Found", ecmwf_fixturehttp._headers({}), None)
            return inner(req, timeout)

        return opener, inner

    def hosts(self, inner) -> list[str]:
        return [next(b for b in ecmwf_forecast.MIRRORS if u.startswith(b + "/")) for u, _ in inner.requests]

    def daily(self, opener, slept):
        return ecmwf_forecast.handle({"product": "ecmwf", "mode": "daily"}, None, mirror=self.mirror, live=False, opener=opener, metrics=cloudwatch.LocalSink(), today=TODAY, sleep=slept.append)

    def test_a_run_reads_google_clouds_copy_first_and_asks_aws_nothing(self):
        opener, inner = self.copies()
        r = self.daily(opener, [])
        self.assertEqual(r["stopped"], "copied")
        self.assertEqual(set(self.hosts(inner)), {ecmwf_forecast.MIRRORS[0]})
        files = json.loads((self.root / "ecmwf" / TODAY.isoformat() / "manifest.json").read_text())["files"]
        self.assertTrue(all(f["url"].startswith(ecmwf_forecast.MIRRORS[0] + "/") for f in files))

    def test_a_copy_that_keeps_throttling_hands_the_rest_of_the_run_to_the_next(self):
        gcs, aws = ecmwf_forecast.MIRRORS
        opener, inner = self.copies(throttle=(gcs,))
        slept: list[float] = []
        with self.assertLogs("ingest", "WARNING") as logs:
            r = self.daily(opener, slept)
        self.assertEqual(r["stopped"], "copied")
        self.assertEqual(self.hosts(inner)[:4], [gcs] * 4)  # the probe and 3 retries, once
        self.assertEqual(set(self.hosts(inner)[4:]), {aws})  # never back to the throttling copy this run
        self.assertEqual(slept, [30.0, 60.0, 120.0])
        self.assertEqual(r["requests"], 4 + 1 + 15 * (1 + fx.FIXTURE_MEMBERS))
        self.assertTrue(any(f"asking {aws} for the rest of this run" in m for m in logs.output))
        self.assertTrue(np.allclose(ecmwf_forecast.read_issue(self.root, TODAY, "mean")[:, 10, 10], expected_issue_stats()[0], atol=1e-3))

    def test_every_copy_throttling_fails_the_run_and_writes_nothing(self):
        opener, inner = self.copies(throttle=ecmwf_forecast.MIRRORS)
        slept: list[float] = []
        with self.assertRaises(polite.RetryLater):
            self.daily(opener, slept)
        self.assertEqual(len(inner.requests), 8)  # the probe and 3 retries, on each copy
        self.assertEqual(slept, [30.0, 60.0, 120.0] * 2)
        self.assertIsNone(self.mirror.read_json("ecmwf/index.json"))
        self.assertIsNone(self.mirror.read_json("ecmwf/refused.json"))  # not a refusal: the next scheduled run asks again

    def test_copies_that_hang_on_connect_end_the_run_inside_the_invocations_time(self):
        """Both copies accept no connection and every request waits out the
        client's whole timeout: unbounded, the probe would take 4 requests
        and 210 s of backoff on each copy (about 1,380 s against the Lambda's
        900 s), and the timeout would leave the lease held."""
        import urllib.error

        class Clock:
            now = 0.0

        class Left:
            def get_remaining_time_in_millis(self):
                return int((900.0 - Clock.now) * 1000)

        asked: list[str] = []

        def hangs(req, timeout=None):
            asked.append(req.full_url)
            Clock.now += timeout
            raise urllib.error.URLError(TimeoutError("timed out"))

        def sleep(s):
            Clock.now += s

        with self.assertLogs("ingest", "WARNING"), self.assertRaises(polite.RetryLater):
            ecmwf_forecast.handle({"product": "ecmwf", "mode": "daily"}, Left(), mirror=self.mirror, live=False, opener=hangs, metrics=cloudwatch.LocalSink(), today=TODAY, clock=lambda: Clock.now, sleep=sleep)
        gcs, aws = ecmwf_forecast.MIRRORS
        self.assertEqual({u.split("/")[2] for u in asked}, {gcs.split("/")[2], aws.split("/")[2]})  # both copies were tried
        self.assertLessEqual(Clock.now, 900.0 - ecmwf_forecast.STEP_RESERVE_S)  # time left to release the lease and publish
        self.assertLess(len(asked), 8)
        with lease.hold(self.mirror, ecmwf_forecast.PRODUCT):  # the lease was released
            pass
        self.assertIsNone(self.mirror.read_json("ecmwf/refused.json"))

    def test_a_step_not_on_the_first_copy_yet_comes_from_the_next_and_the_run_goes_back(self):
        gcs, aws = ecmwf_forecast.MIRRORS
        opener, inner = self.copies(missing={gcs: {48}})
        r = self.daily(opener, [])
        self.assertEqual(r["stopped"], "copied")
        step48 = [h for (u, _), h in zip(inner.requests, self.hosts(inner)) if "000000-48h-" in u]
        self.assertEqual(step48, [gcs] + [aws] * (1 + fx.FIXTURE_MEMBERS))  # its index 404 on Google's, then all of it from AWS's
        later = [h for (u, _), h in zip(inner.requests, self.hosts(inner)) if "000000-72h-" in u]
        self.assertEqual(set(later), {gcs})  # a 404 moves that request only
        files = json.loads((self.root / "ecmwf" / TODAY.isoformat() / "manifest.json").read_text())["files"]
        self.assertEqual([f["url"].split("/")[2] for f in files[:3]], [gcs.split("/")[2], aws.split("/")[2], gcs.split("/")[2]])

    def test_an_issue_on_no_copy_is_not_published(self):
        steps = set(ecmwf_forecast.STEPS)
        opener, inner = self.copies(missing={b: steps for b in ecmwf_forecast.MIRRORS})
        r = self.daily(opener, [])
        self.assertEqual(r["stopped"], "not_published")
        self.assertEqual(len(inner.requests), 4)  # today's and yesterday's probe, each on both copies

    def test_a_403_stops_writes_the_marker_and_the_day_asks_nothing_more(self):
        self.go(today=TODAY - dt.timedelta(days=1))  # something held, so the lag has a value
        refuse = ecmwf_fixturehttp.EcmwfFixtureOpener(refuse=True)
        with unittest.mock.patch.object(manifest, "utc_now", return_value=NOW), self.assertRaises(polite.StopRun):
            ecmwf_forecast.handle({"product": "ecmwf", "mode": "daily"}, None, mirror=self.mirror, live=False, opener=refuse, metrics=self.metrics, today=TODAY)
        self.assertEqual(len(refuse.requests), 1)  # never retried
        self.assertEqual(self.mirror.read_json("ecmwf/refused.json"), {"v": 1, "at": NOW})
        self.assertEqual(self.metrics.published, [("ecmwf", 0), ("ecmwf", 1)])  # published on the way out
        r = self.go(opener=ecmwf_fixturehttp.EcmwfFixtureOpener(refuse=True), metrics=self.metrics)
        self.assertEqual((r["stopped"], r["requests"], r["refusedAt"]), ("refused_today", 0, NOW))
        self.assertEqual(self.metrics.published[-1], ("ecmwf", 1))
        # The next UTC day tries again.
        r = self.go(today=TODAY + dt.timedelta(days=1))
        self.assertEqual(r["stopped"], "copied")

    def test_another_run_holding_the_lease_is_left_alone(self):
        self.go(today=TODAY - dt.timedelta(days=2))
        with lease.hold(self.mirror, "ecmwf"):
            r = self.go()
        self.assertEqual((r["stopped"], r["requests"], r["lagDays"]), ("busy", 0, 2))
        self.assertEqual(self.metrics.published, [("ecmwf", 2)])
        self.assertEqual(self.go()["stopped"], "copied")  # control: released, the next run works

    def test_a_bad_file_fails_the_run_and_still_publishes(self):
        self.go(today=TODAY - dt.timedelta(days=1))
        with unittest.mock.patch.object(ecmwf_forecast, "daily_mm", side_effect=ecmwf_forecast.EcmwfFormatError("day 0 has 9999 mm")), self.assertRaises(ecmwf_forecast.EcmwfFormatError):
            self.go()
        self.assertEqual(self.metrics.published, [("ecmwf", 1)])

    def test_sweeps_old_work_and_unlisted_arrays(self):
        stale = TODAY - dt.timedelta(days=3)
        self.go(today=stale, context=Context(2, lambda: len(self.opener.requests)))  # leaves work for an issue three days ago
        self.assertTrue((self.root / ecmwf_forecast.work_prefix(stale)).exists())
        ecmwf_forecast.write_issue(self.mirror, TODAY - dt.timedelta(days=4), np.zeros((4, 15, ecmwf_forecast.ROWS, ecmwf_forecast.COLS), np.float32), 4)
        r = self.go()
        self.assertFalse((self.root / ecmwf_forecast.work_prefix(stale)).exists())
        self.assertFalse((self.root / "ecmwf" / (TODAY - dt.timedelta(days=4)).isoformat()).exists())
        self.assertIn((TODAY - dt.timedelta(days=4)).isoformat(), r["swept"])
        self.assertTrue((self.root / "ecmwf" / TODAY.isoformat()).exists())

    def test_through_s3(self):
        s3 = FakeS3()
        self.mirror = zarrstore.S3Mirror(s3, "bucket", "")
        r = self.go()
        self.assertEqual(r["stopped"], "copied")
        keys = s3.keys("bucket")
        self.assertIn("ecmwf/index.json", keys)
        self.assertIn(f"ecmwf/{TODAY.isoformat()}/zarr.json", keys)
        self.assertIn("ecmwf/zarr.json", keys)
        self.assertFalse(any(k.startswith("ingest-state/ecmwf/work/") for k in keys))
        self.assertNotIn("ingest-state/ecmwf/lease.json", keys)  # released
        self.assertEqual(sum(k.startswith(f"ecmwf/{TODAY.isoformat()}/c/") for k in keys), 4 * 15 * 25)


class Handler(unittest.TestCase):
    def test_routes_the_event_and_refuses_another_shape(self):
        with tempfile.TemporaryDirectory() as tmp, unittest.mock.patch.dict(os.environ, {"MIRROR_URL": Path(tmp).as_uri(), "FEED_SOURCE": "fixtures"}):
            sink = cloudwatch.LocalSink()
            r = lambda_handler.handler({"product": "ecmwf", "mode": "daily"}, metrics=sink, today=lambda: TODAY)
            self.assertEqual((r["stopped"], r["source"]), ("copied", "fixtures"))
            self.assertEqual(sink.published, [("ecmwf", 0)])
            for ev in [{"product": "ecmwf"}, {"product": "ecmwf", "mode": "monthly"}, {"product": "ecmwf", "mode": "daily", "month": "2026-01"}]:
                with self.subTest(ev), self.assertRaises(ecmwf_forecast.BadEvent):
                    lambda_handler.handler(ev)
            with self.assertRaises(lambda_handler.BadEvent):  # control: the finals' validation is unchanged
                lambda_handler.handler({"product": "nope", "mode": "daily"})



class Shipping(unittest.TestCase):
    def test_the_image_copies_the_ecmwf_job_and_its_imports_but_no_test_code(self):
        import re
        import shutil
        import subprocess

        files = [f for ln in (HERE / "Dockerfile").read_text().splitlines() if ln.startswith("COPY ") for f in re.findall(r"(\S+\.py)", ln)]
        self.assertIn("ecmwf_forecast.py", files)
        self.assertNotIn("ecmwf_fixturehttp.py", files)
        self.assertNotIn("ecmwf_qm_fit.py", files)
        with tempfile.TemporaryDirectory() as tmp:
            for f in files:
                shutil.copy(HERE / f, tmp)
            p = subprocess.run([sys.executable, "-E", "-s", "-c", "import lambda_handler, ecmwf_forecast"], cwd=tmp, capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stderr)

    def test_the_committed_fixture_matches_its_generator(self):
        with tempfile.TemporaryDirectory() as tmp:
            fx.main(Path(tmp))
            made = sorted(p.name for p in Path(tmp).iterdir())
            committed = sorted(p.name for p in fx.HERE.iterdir() if p.suffix in (".grib2", ".index"))
            self.assertEqual(made, committed)
            self.assertEqual(len(made), 30)
            for name in made:
                self.assertEqual((Path(tmp) / name).read_bytes(), (fx.HERE / name).read_bytes(), name)


if __name__ == "__main__":
    unittest.main()
