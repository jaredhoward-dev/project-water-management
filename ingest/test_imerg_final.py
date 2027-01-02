"""imerg_final.py (issue #1007): IMERG Final's whole record into `imerg_final`.

The backfill from 1998 in resumable batches (each run continues after
`finalThrough`, never asking again for a day held from the same granule),
CMR's oldest-first pages (a full page's newest day left to the next page,
the newest version winning), a month written at a time and what a stopped
run fetched kept, gaps (not held, blocking nothing), V07 then V08 with each
day's version, a re-walk for a reprocessing, the manifest rules, a 403 or
401 that stops the run and marks the day, the lease, the S3 path, the metric
on every exit and the token sent to OPeNDAP only.

No network and no token: CMR and OPeNDAP are imerg_fixture.FakeEarthdata.

    ingest/.venv/bin/python -m unittest test_imerg_final   (from ingest/)
"""

import datetime as dt
import json
import os
import sys
import tempfile
import unittest
import unittest.mock
import urllib.error
import urllib.parse
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE / "fixtures" / "imerg"))

import cloudwatch  # noqa: E402
import imerg  # noqa: E402
import imerg_final  # noqa: E402
import imerg_fixture  # noqa: E402
import lambda_handler  # noqa: E402
import lease  # noqa: E402
import make_imerg_fixture as fx  # noqa: E402
import manifest  # noqa: E402
import polite  # noqa: E402
import zarrstore  # noqa: E402
from fakes3 import FakeS3  # noqa: E402

D = dt.date
TODAY = D(2026, 12, 9)
EVENT = {"product": "imerg_final", "mode": "update"}
START = imerg_final.RECORD_START


def region_expected(day: dt.date, values=None) -> np.ndarray:
    """The copy's (lat, lon) values for `day`, cell by cell from the fixture's coordinates."""
    g = fx.global_values(day) if values is None else values
    rows = [fx.lat_index(imerg_final.GRID.origin["lat"] + r * imerg_final.GRID.step) for r in range(imerg_final.GRID.rows)]
    cols = [fx.lon_index(imerg_final.GRID.origin["lon"] + c * imerg_final.GRID.step) for c in range(imerg_final.GRID.cols)]
    return np.asarray(g[np.ix_(cols, rows)].T, dtype=np.float32)


def opendap_days(fake) -> list[dt.date]:
    """The days the fake was asked an OPeNDAP subset for, in order."""
    out = []
    for url, _ in fake.requests:
        if url.startswith(imerg_fixture.OPENDAP):
            m = imerg_fixture._GRANULE.search(urllib.parse.unquote(urllib.parse.urlparse(url).path))
            out.append(dt.datetime.strptime(m[4], "%Y%m%d").date())
    return out


def searches(fake) -> int:
    return sum(1 for u, _ in fake.requests if u.startswith(imerg_fixture.CMR))


def days(first: dt.date, last: dt.date) -> list[dt.date]:
    return [first + dt.timedelta(days=k) for k in range((last - first).days + 1)]


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "mirror"
        self.env = unittest.mock.patch.dict(os.environ, {"MIRROR_URL": f"file://{self.root}", "FEED_SOURCE": "fixtures"})
        self.env.start()
        self.metrics = cloudwatch.LocalSink()

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()

    def fake(self, v07=(START, D(1998, 2, 20)), **kw):
        return imerg_fixture.FakeEarthdata(latest=TODAY - dt.timedelta(days=1), final_v07=v07, **kw)

    def run_job(self, opener, event=None, today=TODAY, **kw):
        return lambda_handler.handler({**EVENT, **(event or {})}, opener=opener, metrics=self.metrics, today=lambda: today, **kw)

    def manifest(self) -> dict:
        return json.loads((self.root / "imerg_final" / "manifest.json").read_text())

    def stored(self, first: dt.date, n: int) -> np.ndarray:
        return zarrstore.read_finals(self.root, "imerg_final", first, n)

    def held(self) -> dict:
        return {manifest.imerg_final_file(f["url"])[0]: f for f in self.manifest()["files"]}


class Search(unittest.TestCase):
    def test_the_search_url_asks_final_oldest_first(self):
        q = urllib.parse.parse_qs(urllib.parse.urlparse(imerg.search_url(D(1998, 1, 1), D(2026, 12, 8), imerg_final.COLLECTION, imerg_final.PAGE_SIZE, "start_date")).query)
        self.assertEqual(q["short_name"], ["GPM_3IMERGDF"])
        self.assertEqual(q["version[]"], ["07", "08"])
        self.assertEqual(q["temporal"], ["1998-01-01T00:00:00Z,2026-12-08T23:59:59Z"])
        self.assertEqual((q["sort_key"], q["page_size"]), (["start_date"], ["64"]))

    def test_final_and_late_granule_names_are_told_apart(self):
        final = imerg_fixture.opendap_url(D(2025, 9, 30), "07", imerg_fixture.FINAL)
        late = imerg_fixture.opendap_url(D(2025, 9, 30), "07")
        self.assertIn("C2723754864-GES_DISC", final)
        self.assertEqual(imerg.granule_day(final, imerg_final.COLLECTION), (D(2025, 9, 30), "V07B"))
        self.assertIsNone(imerg.granule_day(late, imerg_final.COLLECTION))
        self.assertIsNone(imerg.granule_day(final))  # Late's reader doesn't take a Final granule
        self.assertEqual(manifest.imerg_final_file(final), ("2025-09-30", "V07"))
        self.assertIsNone(manifest.imerg_final_file(late))

    def test_a_late_granule_in_a_final_search_stops_the_run(self):
        body = json.dumps({"items": [imerg_fixture.umm_item(D(2025, 9, 1), "07")]}).encode()
        with self.assertRaisesRegex(imerg.ImergFormatError, "doesn't know the name"):
            imerg.parse_search(body, D(2025, 9, 1), D(2025, 9, 2), imerg_final.COLLECTION)

    def test_the_newest_version_a_day_has_wins(self):
        d = D(2025, 9, 1)
        body = json.dumps({"items": [imerg_fixture.umm_item(d, v, imerg_fixture.FINAL) for v in ("07", "08")]}).encode()
        got = imerg.parse_search(body, d, d, imerg_final.COLLECTION)
        self.assertEqual((got[d].version, got[d].tag), ("V08", "V08A"))


class Backfill(Base):
    def test_resumable_batches_from_the_record_start(self):
        fake = self.fake()
        out = self.run_job(fake, {"maxDays": 40})
        self.assertEqual((out["stopped"], out["copied"], out["first"], out["last"]), ("max_days", 40, "1998-01-01", "1998-02-09"))
        self.assertEqual(opendap_days(fake), days(START, D(1998, 2, 9)))
        m = self.manifest()
        self.assertEqual((m["finalThrough"], m["prelimThrough"], m["years"], m["revision"], m["changes"]), ("1998-02-09", None, {"first": 1998, "last": 1998}, 1, []))
        self.assertEqual({f["version"] for f in m["files"]}, {"V07"})
        self.assertTrue(all("GPM_3IMERGDF.07%3A3B-DAY.MS.MRG.3IMERG." in f["url"] and f["url"].endswith(".V07B.nc4") for f in m["files"]))
        self.assertEqual([manifest.imerg_final_file(f["url"])[0] for f in m["files"]], [d.isoformat() for d in days(START, D(1998, 2, 9))])

        # The next batch continues after finalThrough: no request for a held day.
        fake2 = self.fake()
        out = self.run_job(fake2, {"maxDays": 5})
        self.assertEqual((out["first"], out["last"], out["stopped"]), ("1998-02-10", "1998-02-14", "max_days"))
        self.assertEqual(opendap_days(fake2), days(D(1998, 2, 10), D(1998, 2, 14)))

        # Without maxDays it runs to the newest listed day, then a run asks one search and nothing else.
        out = self.run_job(self.fake())
        self.assertEqual((out["stopped"], out["last"]), ("copied", "1998-02-20"))
        fake4 = self.fake()
        out = self.run_job(fake4)
        self.assertEqual((out["stopped"], out["copied"], out["requests"]), ("up_to_date", 0, 1))
        self.assertEqual(searches(fake4), 1)
        self.assertEqual(self.manifest()["finalThrough"], "1998-02-20")

    def test_the_values_land_in_the_finals_layout(self):
        self.run_job(self.fake(v07=(START, D(1998, 1, 3))))
        got = self.stored(START, 3)
        for k in range(3):
            np.testing.assert_array_equal(got[k], region_expected(START + dt.timedelta(days=k)))
        self.assertTrue(np.isnan(got).any() and not np.isnan(got).all(), "the fixture's sea fill and its land both cross")
        meta = json.loads((self.root / "imerg_final" / "zarr.json").read_text())
        self.assertEqual((meta["shape"], meta["attributes"]["firstYear"], meta["dimension_names"]), ([1, 366, 275, 310], 1998, ["year", "doy", "lat", "lon"]))
        self.assertEqual(meta["chunk_grid"]["configuration"]["chunk_shape"], [1, 366, 20, 20])
        # Each file's hash is that day's values, as the manifest spec says.
        for f in self.manifest()["files"]:
            d = D.fromisoformat(manifest.imerg_final_file(f["url"])[0])
            self.assertEqual(f["valuesSha256"], manifest.values_sha256(region_expected(d)[None]))

    def test_one_write_a_month(self):
        writes = []
        real = zarrstore.write_finals

        def spy(root, product, first_day, values, **kw):
            writes.append((first_day, values.shape[0]))
            return real(root, product, first_day, values, **kw)

        with unittest.mock.patch.object(zarrstore, "write_finals", spy):
            self.run_job(self.fake(v07=(D(1998, 1, 20), D(1998, 3, 2))))
        self.assertEqual(writes, [(D(1998, 1, 20), 12), (D(1998, 2, 1), 28), (D(1998, 3, 1), 2)])

    def test_a_full_page_leaves_its_newest_day_to_the_next(self):
        fake = self.fake(v07=(START, D(1998, 1, 20)), final_v08=(D(1998, 1, 5), D(1998, 1, 20)))
        with unittest.mock.patch.object(imerg_final, "PAGE_SIZE", 7):
            out = self.run_job(fake)
        held = self.held()
        self.assertEqual(sorted(held), [d.isoformat() for d in days(START, D(1998, 1, 20))])
        self.assertEqual({d for d, f in held.items() if f["version"] == "V08"}, {d.isoformat() for d in days(D(1998, 1, 5), D(1998, 1, 20))})
        self.assertEqual(opendap_days(fake), days(START, D(1998, 1, 20)))  # each day once, its newest version only
        self.assertGreater(out["searches"], 3)
        self.assertEqual(out["unlisted"]["count"], 0)

    def test_the_time_budget_stops_before_a_request_and_keeps_what_it_fetched(self):
        class Context:
            """600 s left until the fake has served `subsets` OPeNDAP requests, then 30 s (the job and its client both ask)."""

            def __init__(self, fake, subsets):
                self.fake, self.subsets = fake, subsets

            def get_remaining_time_in_millis(self):
                return 600_000 if len(opendap_days(self.fake)) < self.subsets else 30_000

        fake = self.fake()
        out = self.run_job(fake, context=Context(fake, 0))
        self.assertEqual((out["stopped"], out["copied"], out["requests"]), ("deadline", 0, 0))
        self.assertEqual(self.metrics.published[-1], ("imerg_final", (TODAY - D(1997, 12, 31)).days))
        fake = self.fake()
        out = self.run_job(fake, context=Context(fake, 5))
        self.assertEqual(out["stopped"], "deadline")
        self.assertGreater(out["copied"], 0)
        self.assertEqual(self.manifest()["finalThrough"], out["last"])

    def test_a_429_is_not_waited_out_past_the_lambdas_time(self):
        # 230 s left: enough to start a request (the 210 s reserve), not to sleep polite's 30 s backoff, ask again and still write.
        class Context:
            def get_remaining_time_in_millis(self):
                return int((imerg_final.REQUEST_RESERVE_S + 20) * 1000)  # a request may start; a wait and one more may not

        class Busy(imerg_fixture.FakeEarthdata):
            def _subset(self, url):
                if sum(1 for u, _ in self.requests if u.startswith(imerg_fixture.OPENDAP)) > 3:
                    raise urllib.error.HTTPError(url, 429, "Too Many Requests", imerg_fixture._headers({}), None)
                return super()._subset(url)

        slept: list[float] = []
        fake = Busy(latest=TODAY - dt.timedelta(days=1), final_v07=(START, D(1998, 1, 10)))
        with self.assertRaises(polite.RetryLater):
            self.run_job(fake, context=Context(), sleep=slept.append)
        self.assertEqual(slept, [])  # no wait was started
        self.assertEqual(len(self.manifest()["files"]), 3)  # what it fetched is kept
        self.assertFalse((self.root / "ingest-state" / "imerg_final" / "refused.json").exists())  # a 429 is not a refusal
        self.assertEqual(self.run_job(self.fake(v07=(START, D(1998, 1, 10))))["first"], "1998-01-04")

    def test_a_reset_on_connect_is_retried_and_the_run_carries_on(self):
        # 2026-12-10: one "[Errno 104] Connection reset by peer" while opening a request ended a backfill run unhandled.
        class Flaky(imerg_fixture.FakeEarthdata):
            resets = 1

            def _subset(self, url):
                if self.resets and sum(1 for u, _ in self.requests if u.startswith(imerg_fixture.OPENDAP)) > 3:
                    self.resets -= 1
                    raise urllib.error.URLError(ConnectionResetError(104, "Connection reset by peer"))
                return super()._subset(url)

        slept: list[float] = []
        fake = Flaky(latest=TODAY - dt.timedelta(days=1), final_v07=(START, D(1998, 1, 10)))
        with self.assertLogs("ingest", level="WARNING") as logs:
            out = self.run_job(fake, sleep=slept.append)
        self.assertEqual((out["stopped"], out["copied"], out["last"]), ("copied", 10, "1998-01-10"))
        self.assertEqual(slept, [30.0])
        self.assertEqual(sum("could not be reached (attempt 1 of 4): ConnectionResetError" in m for m in logs.output), 1)

    def test_resets_that_persist_end_the_run_as_retry_later_and_keep_what_it_fetched(self):
        # 230 s left: a request may start (the 210 s reserve), the 30 s backoff and another request may not, so the run ends at the first reset.
        class Context:
            def get_remaining_time_in_millis(self):
                return int((imerg_final.REQUEST_RESERVE_S + 20) * 1000)  # a request may start; a wait and one more may not

        class Down(imerg_fixture.FakeEarthdata):
            def _subset(self, url):
                if sum(1 for u, _ in self.requests if u.startswith(imerg_fixture.OPENDAP)) > 3:
                    raise urllib.error.URLError(ConnectionResetError(104, "Connection reset by peer"))
                return super()._subset(url)

        slept: list[float] = []
        fake = Down(latest=TODAY - dt.timedelta(days=1), final_v07=(START, D(1998, 1, 10)))
        with self.assertLogs("ingest", level="WARNING"), self.assertRaises(polite.RetryLater) as cm:
            self.run_job(fake, context=Context(), sleep=slept.append)
        self.assertIn("Connection reset by peer", str(cm.exception))
        self.assertEqual(slept, [])  # no wait was started
        self.assertEqual(len(self.manifest()["files"]), 3)  # what it fetched is kept
        self.assertFalse((self.root / "ingest-state" / "imerg_final" / "refused.json").exists())  # not a refusal
        self.assertEqual(self.run_job(self.fake(v07=(START, D(1998, 1, 10))))["first"], "1998-01-04")  # the next run continues

    def test_a_gap_is_not_held_and_blocks_nothing_after_it(self):
        gap = D(1998, 1, 10)
        out = self.run_job(self.fake(v07=(START, D(1998, 1, 20)), missing={gap}))
        self.assertEqual(out["unlisted"], {"count": 1, "first": "1998-01-10", "last": "1998-01-10"})
        held = self.held()
        self.assertNotIn(gap.isoformat(), held)
        self.assertEqual(len(held), 19)
        self.assertEqual(self.manifest()["finalThrough"], "1998-01-20")
        self.assertTrue(np.isnan(self.stored(gap, 1)).all())
        # Published later, a gap day is taken by a re-walk (below), not by the forward run.
        fake = self.fake(v07=(START, D(1998, 1, 20)))
        self.assertEqual(self.run_job(fake)["stopped"], "up_to_date")
        self.assertEqual(opendap_days(fake), [])

    def test_a_record_that_starts_late_is_one_unlisted_run(self):
        out = self.run_job(self.fake(v07=(D(2025, 9, 28), D(2025, 9, 30))))
        # One search finds the first listed day however far on; the days before it are reported, not asked for.
        self.assertEqual(out["unlisted"], {"count": (D(2025, 9, 28) - START).days, "first": "1998-01-01", "last": "2025-09-27"})
        self.assertEqual(out["searches"], 1)
        self.assertEqual((out["first"], out["last"]), ("2025-09-28", "2025-09-30"))
        self.assertEqual(self.manifest()["years"], {"first": 2025, "last": 2025})


class Versions(Base):
    def test_v07_ends_and_v08_days_follow_each_with_its_version(self):
        self.run_job(self.fake(v07=(D(2025, 9, 25), D(2025, 9, 30))))
        out = self.run_job(self.fake(v07=(D(2025, 9, 25), D(2025, 9, 30)), final_v08=(D(2025, 10, 1), D(2025, 10, 4))))
        self.assertEqual((out["first"], out["last"], out["versions"]), ("2025-10-01", "2025-10-04", ["V08"]))
        held = self.held()
        self.assertEqual({d: f["version"] for d, f in held.items()}, {**{d.isoformat(): "V07" for d in days(D(2025, 9, 25), D(2025, 9, 30))}, **{d.isoformat(): "V08" for d in days(D(2025, 10, 1), D(2025, 10, 4))}})
        self.assertTrue(held["2025-10-01"]["url"].endswith(".V08A.nc4"))

    def test_a_rewalk_takes_v08_over_the_held_v07_days(self):
        first, last = D(1998, 1, 25), D(1998, 2, 3)
        self.run_job(self.fake(v07=(first, last)))
        before = self.manifest()

        def v08_values(day, version):
            v = fx.global_values(day).copy()
            if version == "08":
                v[fx.lon_index(20.05), fx.lat_index(-30.05)] += 1.5
            return v

        fake = self.fake(v07=(first, last), final_v08=(first, last), values=v08_values)
        self.assertEqual(self.run_job(fake)["stopped"], "up_to_date")  # the forward run doesn't look back
        out = self.run_job(fake, {"from": first.isoformat(), "maxDays": 4})
        self.assertEqual((out["stopped"], out["copied"], out["walking"]), ("max_days", 4, True))
        self.assertEqual(json.loads((self.root / "ingest-state" / "imerg_final" / "walk.json").read_text())["next"], first.isoformat())
        out = self.run_job(fake)  # the daily run carries the re-walk on
        self.assertEqual((out["stopped"], out["walking"]), ("copied", False))
        self.assertFalse((self.root / "ingest-state" / "imerg_final" / "walk.json").exists())
        self.assertEqual(opendap_days(fake), days(first, last))  # each day once across the two runs
        m = self.manifest()
        self.assertEqual({f["version"] for f in m["files"]}, {"V08"})
        self.assertEqual(m["finalThrough"], last.isoformat())
        # One revision per month written, each with one change over its changed days.
        self.assertEqual(m["revision"], before["revision"] + 3)
        self.assertEqual([c["days"] for c in m["changes"]], [["1998-01-25", "1998-01-28"], ["1998-01-29", "1998-01-31"], ["1998-02-01", "1998-02-03"]])
        self.assertEqual({c["cellsChanged"] for c in m["changes"]}, {4, 3})
        self.assertEqual({c["maxAbsDiff"] for c in m["changes"]}, {1.5})
        np.testing.assert_array_equal(self.stored(first, 1)[0], region_expected(first, v08_values(first, "08")))

    def test_a_new_granule_with_the_same_values_moves_the_url_not_the_revision(self):
        first, last = D(1998, 1, 1), D(1998, 1, 3)
        self.run_job(self.fake(v07=(first, last)))
        out = self.run_job(self.fake(v07=(first, last), final_v08=(first, last)), {"from": first.isoformat()})
        self.assertEqual(out["changed"], 0)
        m = self.manifest()
        self.assertEqual((m["revision"], m["changes"]), (1, []))
        self.assertEqual({f["version"] for f in m["files"]}, {"V08"})

    def test_a_rewalk_from_a_day_outside_the_record_is_refused(self):
        for bad in ("1997-12-31", TODAY.isoformat(), "1998-1-1", 19980101):
            with self.subTest(bad=bad), self.assertRaises(imerg_final.BadEvent):
                self.run_job(self.fake(), {"from": bad})


class Events(Base):
    def test_bad_events_are_refused(self):
        for ev in ({"mode": "recent"}, {"maxDays": 0}, {"maxDays": True}, {"days": 3}):
            with self.subTest(ev=ev), self.assertRaises(imerg_final.BadEvent):
                self.run_job(self.fake(), ev)


class Manifest(unittest.TestCase):
    def entry(self, day: dt.date, version="V07", url=None) -> dict:
        return {
            "url": url or imerg_fixture.opendap_url(day, version[1:], imerg_fixture.FINAL),
            "etag": None,
            "lastModified": None,
            "size": 1,
            "valuesSha256": "0" * 64,
            "revision": 1,
            "fetchedAt": "2026-12-09T00:00:00Z",
            "version": version,
        }

    def m(self, files, final_through=None, prelim_through=None) -> dict:
        m = manifest.new("imerg_final")
        m.update(files=files, finalThrough=final_through, prelimThrough=prelim_through, years={"first": 1998, "last": 1998} if files else {"first": None, "last": None})
        return m

    def test_a_valid_manifest(self):
        manifest.validate(self.m([self.entry(D(1998, 1, 1)), self.entry(D(1998, 1, 3), "V08")], "1998-01-03"))
        self.assertEqual(manifest.new("imerg_final")["grid"]["step"], 0.1)

    def test_what_it_refuses(self):
        d = D(1998, 1, 1)
        late = self.entry(d, url=imerg_fixture.opendap_url(d, "07"))
        no_version = {k: v for k, v in self.entry(d).items() if k != "version"}
        cases = {
            "not an IMERG Final daily granule": self.m([late]),
            "must carry its granule's version": self.m([no_version]),
            "must carry its granule's version \\(V07\\), got 'V08'": self.m([self.entry(d) | {"version": "V08"}]),
            "lists a day twice": self.m([self.entry(d), self.entry(d, "V08")]),
            "runs past the newest day": self.m([self.entry(d)], "1998-01-02"),
            "has no preliminary days": self.m([self.entry(d)], "1998-01-01", "1998-01-01"),
        }
        for msg, m in cases.items():
            with self.subTest(msg=msg), self.assertRaisesRegex(ValueError, msg):
                manifest.validate(m)


class Refusal(Base):
    def test_a_refusal_stops_the_run_keeps_what_it_fetched_and_marks_the_day(self):
        class Flaky(imerg_fixture.FakeEarthdata):
            def _subset(self, url):
                if sum(1 for u, _ in self.requests if u.startswith(imerg_fixture.OPENDAP)) > 3:
                    raise urllib.error.HTTPError(url, 403, "Forbidden", imerg_fixture._headers({}), None)
                return super()._subset(url)

        fake = Flaky(latest=TODAY - dt.timedelta(days=1), final_v07=(START, D(1998, 1, 10)))
        with self.assertRaises(polite.StopRun) as caught:
            self.run_job(fake)
        self.assertEqual(caught.exception.status, 403)
        self.assertEqual(len(self.manifest()["files"]), 3)
        marker = json.loads((self.root / "ingest-state" / "imerg_final" / "refused.json").read_text())
        self.assertEqual((marker["status"], marker["host"]), (403, "opendap.earthdata.nasa.gov"))
        self.assertFalse((self.root / "ingest-state" / "imerg_late" / "refused.json").exists())  # Late's day is its own
        n = len(fake.requests)
        self.assertEqual(self.run_job(fake)["stopped"], "refused_today")
        self.assertEqual(len(fake.requests), n)
        self.assertEqual(self.run_job(self.fake(), today=TODAY + dt.timedelta(days=1))["first"], "1998-01-04")

    def test_a_401_from_cmr_or_opendap_stops_too(self):
        for host in ("cmr.earthdata.nasa.gov", "opendap.earthdata.nasa.gov"):
            with self.subTest(host=host):
                self.tearDown()
                self.setUp()
                with self.assertRaises(polite.StopRun):
                    self.run_job(self.fake(refuse={host: 401}))
                self.assertTrue((self.root / "ingest-state" / "imerg_final" / "refused.json").exists())


class LeaseAndS3(Base):
    def test_a_run_ends_quietly_while_another_holds_the_product(self):
        fake = self.fake()
        with lease.hold(zarrstore.LocalMirror(self.root), "imerg_final"):
            out = self.run_job(fake)
        self.assertEqual(out["stopped"], "busy")
        self.assertEqual(fake.requests, [])
        self.assertEqual(len(self.metrics.published), 1)

    def test_a_run_through_s3(self):
        s3 = FakeS3()
        with unittest.mock.patch.dict(os.environ, {"MIRROR_URL": "s3://bucket"}):
            out = self.run_job(self.fake(), {"maxDays": 3}, s3_client=s3)
            self.assertEqual(out["copied"], 3)
            out = self.run_job(self.fake(v07=(START, D(1998, 1, 3)), final_v08=(START, D(1998, 1, 3))), {"from": "1998-01-01"}, s3_client=s3)
        self.assertEqual((out["stopped"], out["copied"], out["walking"]), ("copied", 3, False))  # the V08 re-walk replaced all three days
        keys = s3.keys("bucket")
        self.assertIn("imerg_final/manifest.json", keys)
        self.assertTrue(any(k.startswith("imerg_final/c/0/") for k in keys))
        self.assertNotIn("ingest-state/imerg_final/lease.json", keys)
        self.assertNotIn("ingest-state/imerg_final/walk.json", keys)  # the finished re-walk deleted its cursor
        self.assertIn(("put", "ingest-state/imerg_final/walk.json"), s3.calls)


class MetricAndToken(Base):
    def test_every_exit_publishes_today_minus_final_through(self):
        self.run_job(self.fake(v07=(D(2025, 9, 29), D(2025, 9, 30))))
        self.run_job(self.fake(v07=(D(2025, 9, 29), D(2025, 9, 30))))
        lag = (TODAY - D(2025, 9, 30)).days
        self.assertEqual(self.metrics.published, [("imerg_final", lag)] * 2)

    def test_live_mode_sends_the_token_to_opendap_only(self):
        token = "test-token-not-real"

        class Secrets:
            def get_secret_value(self, SecretId):
                return {"SecretString": token}

        fake = self.fake(v07=(START, D(1998, 1, 2)), token=token)
        arn = "arn:aws:secretsmanager:af-south-1:000000000000:secret:water-management/ingest/earthdata-token-AbCdEf"
        real = imerg.EarthdataOpener
        with unittest.mock.patch.dict(os.environ, {"FEED_SOURCE": "live", "EARTHDATA_TOKEN_SECRET_ARN": arn}):
            with unittest.mock.patch.object(imerg, "EarthdataOpener", lambda t: real(t, fake)):
                out = imerg_final.handle(EVENT, metrics=self.metrics, today=lambda: TODAY, secrets_client=Secrets(), sleep=lambda s: None)
        self.assertEqual(out["copied"], 2)
        for url, headers in fake.requests:
            if urllib.parse.urlparse(url).hostname == "cmr.earthdata.nasa.gov":
                self.assertNotIn("Authorization", headers)
            else:
                self.assertEqual(headers.get("Authorization"), f"Bearer {token}")
        self.assertNotIn(token, json.dumps(out))


class FixturesRun(Base):
    def test_the_default_fixtures_run_walks_to_the_synthetic_record(self):
        with unittest.mock.patch.object(imerg_final, "FIXTURE_V07", (D(2025, 9, 28), D(2025, 9, 30))):
            out = lambda_handler.handler(dict(EVENT), metrics=self.metrics, today=lambda: TODAY)
        self.assertEqual((out["first"], out["last"], out["source"]), ("2025-09-28", "2025-09-30", "fixtures"))


if __name__ == "__main__":
    unittest.main()
