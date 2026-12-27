"""The time bound (polite.py, "The time bound"): no attempt starts unless the
invocation can outlast it and still end cleanly.

- every retry is weighed as its wait plus one request timeout, whatever
  caused it (a 429 with a long Retry-After and a short body here; a
  connection that can't be opened in test_polite.py);
- a client refuses a budget whose reserve is under one timeout plus
  its polite.finish_s (what that must hold is test_fetch_floor.py's);
- every product's configured numbers keep that, against the Lambda's own
  timeout (infra/ingest.tf), and no job hands a client a bare `may_retry`;
- IMERG Late and Final, end to end on a fake clock: a 429 with a long
  Retry-After, and a short body, each followed by a host that hangs, near the
  deadline. Before, their reserves (60 and 90 s) were under the 120 s timeout
  and the retry was weighed as its wait alone, so the run outlived the Lambda.

- structure, read from the sources: every HTTP call behind a gate; every
  body read against its attempt's deadline (a body that trickles in can't
  outlive the invocation; the behaviour is in test_polite.py's
  AttemptDeadlines); a download reaching `dest` only by rename
  (NoPartialFile there); Earthdata Login's calls gated on the budget
  (test_earthdata.py's TimeBound).

All on a fake clock: nothing sleeps, nothing touches the network.

    ingest/.venv/bin/python -m unittest test_time_bounds
"""

import datetime as dt
import json
import os
import re
import sys
import tempfile
import unittest
import unittest.mock
import urllib.error
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE / "fixtures"))

import agera5  # noqa: E402
import awsclient  # noqa: E402
import c3s_seasonal  # noqa: E402
import chirps_final  # noqa: E402
import cloudwatch  # noqa: E402
import ecmwf_forecast  # noqa: E402
import era5land  # noqa: E402
import imerg  # noqa: E402
import imerg_final  # noqa: E402
import imerg_fixture  # noqa: E402
import lambda_handler  # noqa: E402
import manifest  # noqa: E402
import nasapower  # noqa: E402
import polite  # noqa: E402
import test_polite  # noqa: E402

FakeResponse, FakeServer, FakeTime, client = test_polite.FakeResponse, test_polite.FakeServer, test_polite.FakeTime, test_polite.client

#: The request timeout every job's client runs with (none overrides the default).
TIMEOUT = polite.PoliteClient().timeout

#: Every reserve a job holds back before it starts an attempt, by product:
#: the number its client's Budget is built with. A new product adds its row;
#: `test_every_reserve_constant_is_listed` fails until it does.
REQUEST_RESERVES = {
    "rnl, sat (CHIRPS)": (chirps_final, "DOWNLOAD_RESERVE_S"),
    "imerg_late": (imerg, "REQUEST_RESERVE_S"),
    "imerg_final": (imerg_final, "REQUEST_RESERVE_S"),
    "power_et0": (nasapower, "REQUEST_RESERVE_S"),
    "era5l": (era5land, "COLLECT_RESERVE_S"),
    "agera5_et0": (agera5, "COLLECT_RESERVE_S"),
    "c3s": (c3s_seasonal, "COLLECT_RESERVE_S"),
    "ecmwf": (ecmwf_forecast, "STEP_RESERVE_S"),
}
#: Reserves that gate no request (the ECMWF issue's statistics and chunk writes, after its last request).
NOT_A_REQUEST_RESERVE = {("ecmwf_forecast", "FINISH_RESERVE_S")}

_RESERVE = re.compile(r"^([A-Z_]*RESERVE_S)\s*=", re.M)


def job_sources() -> dict[str, str]:
    """Our modules' sources, tests, fixtures' fakes and one-off trials aside."""
    return {f.stem: f.read_text() for f in sorted(HERE.glob("*.py")) if not f.name.startswith("test_") and f.stem != "swot_trial"}


def lambda_timeout_s() -> float:
    m = re.search(r"^\s*ingest_timeout_s\s*=\s*(\d+)\s*$", (HERE.parent / "infra" / "ingest.tf").read_text(), re.M)
    return float(m[1])


class Deadline:
    """A Lambda context on the fake clock: `total` seconds from when it was made."""

    def __init__(self, t: FakeTime, total: float):
        self.t, self.ends = t, t.now + total

    def left(self) -> float:
        return self.ends - self.t.now

    def get_remaining_time_in_millis(self) -> int:
        return int(self.left() * 1000)


class EveryProductsNumbers(unittest.TestCase):
    def test_every_reserve_holds_a_request_that_hangs_and_a_clean_end(self):
        for product, (module, name) in REQUEST_RESERVES.items():
            with self.subTest(product=product):
                reserve = getattr(module, name)
                self.assertGreaterEqual(reserve, polite.least_reserve(TIMEOUT), f"{module.__name__}.{name}: an attempt that hangs for {TIMEOUT:.0f} s would outlive the invocation")
                # And a run can start: the reserve is well inside the Lambda's own timeout.
                self.assertLessEqual(reserve, lambda_timeout_s() / 2)
                polite.PoliteClient(budget=polite.Budget(None, reserve))  # the client accepts it

    def test_every_reserve_covers_the_gate_and_the_work_after_the_last_download(self):
        # A download that starts at the reserve may end one timeout later (polite.py, an attempt's deadline: the
        # invocation is then down to reserve - timeout). What the job still has to do, its AFTER_DOWNLOAD_S of
        # decoding and writes, must be able to START every AWS call with awsclient.GATE_S left, or a run that
        # fetched everything ends as NotCalled. From each module's own constants and its client's own timeout,
        # so a new job, a longer timeout or a lower reserve fails here instead of thinning the margin unseen.
        margins = {}
        for product, (module, name) in REQUEST_RESERVES.items():
            with self.subTest(product=product):
                after = getattr(module, "AFTER_DOWNLOAD_S", None)
                self.assertIsInstance(after, float, f"{module.__name__} names no AFTER_DOWNLOAD_S: what must still start after its last download ends")
                self.assertGreater(after, 0.0)
                reserve = getattr(module, name)
                margins[product] = reserve - TIMEOUT - awsclient.GATE_S - after
                self.assertGreaterEqual(reserve - TIMEOUT, awsclient.GATE_S + after, f"{module.__name__}.{name}: {reserve:.0f} - {TIMEOUT:.0f} s leaves under the gate's {awsclient.GATE_S:.0f} s plus the {after:.0f} s of work after the last download")
        # The numbers the modules' comments and the README give.
        self.assertEqual({p: getattr(m, n) for p, (m, n) in REQUEST_RESERVES.items()}, {"rnl, sat (CHIRPS)": 360.0, "imerg_late": 180.0, "imerg_final": 240.0, "power_et0": 210.0, "era5l": 270.0, "agera5_et0": 270.0, "c3s": 420.0, "ecmwf": 326.0})
        self.assertEqual(margins, {"rnl, sat (CHIRPS)": 2.0, "imerg_late": 2.0, "imerg_final": 2.0, "power_et0": 2.0, "era5l": 2.0, "agera5_et0": 2.0, "c3s": 32.0, "ecmwf": 118.0})

    def test_every_reserve_constant_is_listed(self):
        listed = {(m.__name__, n) for m, n in REQUEST_RESERVES.values()} | NOT_A_REQUEST_RESERVE
        found = {(stem, n) for stem, src in job_sources().items() for n in _RESERVE.findall(src)}
        self.assertEqual(found - listed, set(), "a reserve this test doesn't check: add it to REQUEST_RESERVES")
        self.assertEqual(listed - found, set())

    def test_no_job_gives_a_client_a_bare_may_retry(self):
        # `budget=` is the one way in: it carries the reserve the client checks.
        for stem, src in job_sources().items():
            if stem != "polite":
                with self.subTest(module=stem):
                    self.assertNotIn("may_retry", src)

    def test_a_daily_chirps_run_keeps_time_for_its_listing_request(self):
        # Its last look at CHC's slot is DAILY_RUN_WORK_S before its deadline (lease.hold_host_waiting cuts the
        # last pause short to land there, so no look is a poll late): the listing's floor and the slot-take allowance.
        self.assertEqual(lambda_handler.DAILY_RUN_WORK_S, polite.least_reserve(TIMEOUT) + lambda_handler.SLOT_TAKE_S)
        self.assertGreater(lambda_handler.SLOT_TAKE_S, 0)

    def test_the_lambdas_timeout_is_read_from_infra(self):
        self.assertGreaterEqual(lambda_timeout_s(), 2 * polite.least_reserve(TIMEOUT))

    def test_a_reserve_under_the_timeout_is_refused_when_the_client_is_built(self):
        for reserve in (0.0, 60.0, 90.0, TIMEOUT, polite.least_reserve(TIMEOUT) - 1):
            with self.subTest(reserve=reserve), self.assertRaises(ValueError) as e:
                polite.PoliteClient(budget=polite.Budget(None, reserve))
            self.assertIn("would outlive the invocation", str(e.exception))
        self.assertEqual(polite.PoliteClient(budget=polite.Budget(None, 30.0), timeout=0.0).timeout, 0.0)  # the rule follows the client's own timeout
        with self.assertRaises(ValueError):
            polite.PoliteClient(budget=polite.Budget(None, 400.0), may_retry=lambda wait: True)

    def test_a_budget_without_a_context_allows_everything(self):
        b = polite.Budget(None, 180.0)
        self.assertTrue(b.allows(1e9))
        self.assertIsNone(b.remaining_s())
        self.assertIsInstance(chirps_final.Budget(), polite.Budget)
        self.assertEqual(chirps_final.Budget().reserve_s, chirps_final.DOWNLOAD_RESERVE_S)


class AnsweredThenHangs:
    """An opener on the fake clock: the script's answers first (FakeServer's), then a host that hangs every request for its whole timeout."""

    def __init__(self, t: FakeTime, *script):
        self.t, self.server, self.hung = t, FakeServer(*script), 0

    def __call__(self, req, timeout=None):
        if self.server.script:
            return self.server(req, timeout=timeout)
        self.hung += 1
        self.t.now += timeout
        raise urllib.error.URLError(TimeoutError("timed out"))


class RetriesNearTheDeadline(unittest.TestCase):
    """The client alone. 180 s held back, as IMERG Late does; each case starts with its first attempt allowed (>= 180 s left)."""

    RESERVE = 180.0

    def case(self, total, *script, **kw):
        t = FakeTime()
        ctx = Deadline(t, total)
        opener = AnsweredThenHangs(t, *script)
        c, _ = client(opener, t, budget=polite.Budget(ctx, self.RESERVE), **kw)
        return c, t, ctx, opener

    def test_a_429_with_a_long_retry_after_is_not_waited_out_when_the_next_attempt_could_hang_past_the_reserve(self):
        # 450 s left, Retry-After 200: the wait alone leaves 250 s, over the reserve, and was slept before;
        # the attempt after it can hang 120 s, leaving 130 s, under it.
        c, t, ctx, opener = self.case(450.0, (429, {"Retry-After": "200"}))
        with self.assertLogs("ingest", level="WARNING"), self.assertRaises(polite.RetryLater) as e:
            c.get("https://x/f")
        self.assertEqual((t.slept, opener.hung), ([], 0))
        self.assertGreaterEqual(ctx.left(), self.RESERVE)
        self.assertIn("no time left in this invocation to wait 200 s and ask again (up to 120 s; Retry-After '200')", str(e.exception))

    def test_a_short_body_is_not_asked_for_again_when_the_next_attempt_could_hang_past_the_reserve(self):
        # 320 s left: the 30 s backoff leaves 290 s (slept before), a hung attempt after it 170 s.
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "f.nc4"
            c, t, ctx, opener = self.case(320.0, FakeResponse(b"0123", Content_Length="10"))
            with self.assertRaises(polite.TruncatedDownload) as e:
                c.get("https://x/f", dest=str(dest))
            self.assertIsInstance(e.exception, polite.RetryLater)
            self.assertEqual((t.slept, opener.hung), ([], 0))
            self.assertGreaterEqual(ctx.left(), self.RESERVE)

    def test_a_retry_that_fits_is_made_and_a_hang_after_it_still_leaves_the_reserve(self):
        # 700 s left: 200 s of Retry-After and a hung attempt leave 380 s; the backoff after the hang
        # (60 s, and 120 s more) would leave 200 s, so one more attempt is made, and then no more.
        c, t, ctx, opener = self.case(700.0, (429, {"Retry-After": "200"}))
        with self.assertLogs("ingest", level="WARNING"), self.assertRaises(polite.RetryLater):
            c.get("https://x/f")
        self.assertEqual(t.slept[0], 200.0)
        self.assertGreaterEqual(opener.hung, 1)
        self.assertGreaterEqual(ctx.left(), self.RESERVE)

    def test_whatever_the_time_left_a_request_never_ends_inside_the_reserve(self):
        # Every start the job's own gate allows, each kind of first answer, then a host that hangs.
        answers = {
            "429": lambda: (429, {"Retry-After": "200"}),
            "503": lambda: 503,
            "short body": lambda: FakeResponse(b"0", Content_Length="2"),
            "reset": lambda: urllib.error.URLError(ConnectionResetError(104, "Connection reset by peer")),
        }
        for kind, first in answers.items():
            for total in range(int(self.RESERVE), int(lambda_timeout_s()) + 1, 10):
                c, t, ctx, _ = self.case(float(total), first())
                with self.subTest(kind=kind, total=total), unittest.mock.patch.object(polite.log, "warning"), self.assertRaises(polite.RetryLater):
                    c.get("https://x/f")
                # The first attempt answered at once; every later one was started only with its hang paid for.
                self.assertGreaterEqual(ctx.left(), self.RESERVE, (kind, total))


TODAY = dt.date(2024, 10, 16)
START = imerg_final.RECORD_START


class _Trouble(imerg_fixture.FakeEarthdata):
    """FakeEarthdata on the fake clock: the first `ok` OPeNDAP subsets are
    served, the next one answers `trouble` ("429": Retry-After 200; "short":
    a body cut before its Content-Length), and every one after hangs for the
    client's whole timeout."""

    def __init__(self, t: FakeTime, ok: int, trouble: str, **kw):
        super().__init__(**kw)
        self.t, self.ok, self.trouble, self.subsets, self.hung = t, ok, trouble, 0, 0

    def __call__(self, req, timeout=None):
        if not req.full_url.startswith(imerg_fixture.OPENDAP):
            return super().__call__(req, timeout=timeout)
        self.subsets += 1
        if self.subsets <= self.ok:
            return super().__call__(req, timeout=timeout)
        if self.subsets > self.ok + 1:
            self.hung += 1
            self.t.now += timeout
            raise urllib.error.URLError(TimeoutError("timed out"))
        if self.trouble == "429":
            raise urllib.error.HTTPError(req.full_url, 429, "Too Many Requests", imerg_fixture._headers({"Retry-After": "200"}), None)
        body = super().__call__(req, timeout=timeout).read()
        return FakeResponse(body[: len(body) // 2], Content_Length=str(len(body)))


class ImergNearTheDeadline(unittest.TestCase):
    """imerg_late and imerg_final through the handler. With 300 s left a
    request may start; the trouble's retry (200 s of Retry-After, or the 30 s
    backoff, then a request that hangs 120 s) may not. Before: the Late run
    slept 200 s and hung to 20 s past the deadline; the short body's retry
    hung to 150 s left and the Final run asked yet again."""

    #: What either job needs to write what it fetched and its manifest (the larger of their AFTER_DOWNLOAD_S).
    WRITE_S = 90.0

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "mirror"
        self.env = unittest.mock.patch.dict(os.environ, {"MIRROR_URL": f"file://{self.root}", "FEED_SOURCE": "fixtures"})
        self.env.start()
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(self.env.stop)

    def run_job(self, product: str, trouble: str, ok: int, total: float = 300.0):
        t = FakeTime()
        ctx = Deadline(t, total)
        fake = _Trouble(t, ok, trouble, latest=TODAY - dt.timedelta(days=1), final_v07=(START, dt.date(1998, 1, 10)))
        event = {"product": product, "mode": "recent"} if product == "imerg_late" else {"product": product, "mode": "update"}
        with self.assertRaises(polite.RetryLater):
            if trouble == "429":
                with self.assertLogs("ingest", level="WARNING"):
                    lambda_handler.handler(event, ctx, opener=fake, metrics=cloudwatch.LocalSink(), today=lambda: TODAY, clock=t.clock, sleep=t.sleep)
            else:
                lambda_handler.handler(event, ctx, opener=fake, metrics=cloudwatch.LocalSink(), today=lambda: TODAY, clock=t.clock, sleep=t.sleep)
        return t, ctx, fake

    def check(self, product: str, t: FakeTime, ctx: Deadline, fake: _Trouble, held: int):
        self.assertEqual(fake.hung, 0)  # the attempt that could hang was never started
        self.assertEqual([s for s in t.slept if s > 0], [])  # and its wait never slept
        self.assertGreaterEqual(ctx.left(), self.WRITE_S)  # ended before the deadline, with the time to write
        # Nothing half-written: the manifest lists exactly the days fetched before the trouble, and is valid.
        path = self.root / product / "manifest.json"
        if held == 0 and not path.exists():
            return
        m = json.loads(path.read_text())
        manifest.validate(m)
        self.assertEqual(len(m["files"]), held)
        self.assertFalse((self.root / "ingest-state" / product / "lease.json").exists())  # the lease was released

    def test_late_a_429_with_a_long_retry_after(self):
        t, ctx, fake = self.run_job("imerg_late", "429", ok=2)
        self.check("imerg_late", t, ctx, fake, held=2)

    def test_late_a_short_body(self):
        t, ctx, fake = self.run_job("imerg_late", "short", ok=2)
        self.check("imerg_late", t, ctx, fake, held=2)

    def test_final_a_429_with_a_long_retry_after(self):
        t, ctx, fake = self.run_job("imerg_final", "429", ok=3)
        self.check("imerg_final", t, ctx, fake, held=3)

    def test_final_a_short_body(self):
        t, ctx, fake = self.run_job("imerg_final", "short", ok=3)
        self.check("imerg_final", t, ctx, fake, held=3)

    def test_under_the_reserve_no_request_starts(self):
        for product, reserve in (("imerg_late", imerg.REQUEST_RESERVE_S), ("imerg_final", imerg_final.REQUEST_RESERVE_S)):
            with self.subTest(product=product):
                t = FakeTime()
                fake = _Trouble(t, 99, "429", latest=TODAY - dt.timedelta(days=1), final_v07=(START, dt.date(1998, 1, 10)))
                event = {"product": product, "mode": "recent" if product == "imerg_late" else "update"}
                out = lambda_handler.handler(event, Deadline(t, reserve - 1), opener=fake, metrics=cloudwatch.LocalSink(), today=lambda: TODAY, clock=t.clock, sleep=t.sleep)
                self.assertEqual((out["stopped"], fake.subsets), ("deadline", 0))


class EcmwfNearTheDeadline(unittest.TestCase):
    """Every ECMWF request is gated, the other copy's and a mid-step one
    included: before, Source.get asked the second copy with no look at the
    time left, and a step's requests were gated once, at its start."""

    ISSUE_DAY = dt.date(2026, 10, 27)
    #: What a request needs left to start: its timeout and the step's save.
    FLOOR = polite.least_reserve(TIMEOUT, ecmwf_forecast.CALLS_AFTER_REQUEST)

    def setUp(self):
        import zarrstore

        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.mirror = zarrstore.LocalMirror(Path(self.tmp.name) / "mirror")

    def go(self, t: FakeTime, ctx: Deadline, opener):
        with unittest.mock.patch.object(ecmwf_forecast.log, "warning"), unittest.mock.patch.object(polite.log, "warning"), self.assertRaises(polite.RetryLater):
            ecmwf_forecast.handle({"product": "ecmwf", "mode": "daily"}, ctx, mirror=self.mirror, live=False, opener=opener, metrics=cloudwatch.LocalSink(), today=self.ISSUE_DAY, clock=t.clock, sleep=t.sleep)

    def ended_cleanly(self, ctx: Deadline, started_with: list[float]):
        import lease

        self.assertGreaterEqual(ctx.left(), polite.finish_s(ecmwf_forecast.CALLS_AFTER_REQUEST))  # before the deadline, with the time to end
        self.assertGreaterEqual(min(started_with), self.FLOOR)  # no request started without room to hang
        with lease.hold(self.mirror, ecmwf_forecast.PRODUCT):  # the lease was released
            pass

    def test_both_copies_hanging_from_the_step_reserve_and_from_just_under_a_second_request(self):
        for total, asked in ((ecmwf_forecast.STEP_RESERVE_S, 2), (self.FLOOR + TIMEOUT, 2), (self.FLOOR + TIMEOUT - 1, 1)):  # the last: the other copy's request could not fit
            with self.subTest(total=total):
                t = FakeTime()
                ctx = Deadline(t, total)
                started: list[float] = []

                def hangs(req, timeout=None):
                    started.append(ctx.left())
                    t.now += timeout
                    raise urllib.error.URLError(TimeoutError("timed out"))

                self.go(t, ctx, hangs)
                self.assertEqual(len(started), asked)
                self.ended_cleanly(ctx, started)

    def test_a_request_that_hangs_mid_step(self):
        import ecmwf_fixturehttp

        t = FakeTime()
        ctx = Deadline(t, 600.0)
        inner = ecmwf_fixturehttp.EcmwfFixtureOpener()
        started: list[float] = []
        served: list[str] = []

        def opener(req, timeout=None):
            started.append(ctx.left())
            if len(served) < 2:  # the probe of the issue's last step, then the first step's index
                served.append(req.full_url)
                res = inner(req, timeout=timeout)
                if len(served) == 2:
                    t.now = ctx.ends - 140.0  # that index was slow: 140 s are left, mid-step
                return res
            t.now += timeout  # every request after it hangs, on either copy
            raise urllib.error.URLError(TimeoutError("timed out"))

        self.go(t, ctx, opener)
        self.assertEqual(len(started), 2)  # the step's next request was never started, on either copy
        self.ended_cleanly(ctx, started)


class CdsNearTheDeadline(unittest.TestCase):
    """cdsjob.LiveCds (ERA5-Land, AgERA5, C3S): every call to the CDS API
    (its session's 60 s timeout) is gated, and the result download is gated
    after `get_results`, not before it."""

    class _Api:
        """ecmwf-datastores-client's Client, each call taking `takes` fake seconds."""

        def __init__(self, t: FakeTime, takes: float):
            self.t, self.takes, self.calls = t, takes, []

        def _spend(self, what):
            self.calls.append(what)
            self.t.now += self.takes

        def get_remote(self, rid):
            self._spend("get_remote")
            return type("Remote", (), {"status": "successful", "collection_id": "d", "request": {}})()

        def get_jobs(self, **kw):
            self._spend("get_jobs")
            return type("Jobs", (), {"request_ids": ["r1"]})()

        def submit(self, dataset, request):
            self._spend("submit")
            return type("Remote", (), {"request_id": "r1"})()

        def get_results(self, rid):
            self._spend("get_results")
            return type("Results", (), {"location": "https://x/result.nc", "content_length": 4})()

    def live(self, total: float, takes: float = 0.0, reserve: float = 180.0):
        import cdsjob

        t = FakeTime()
        ctx = Deadline(t, total)
        budget = polite.Budget(ctx, reserve, cdsjob.CALLS_AFTER_REQUEST)
        started: list[float] = []

        def hangs(req, timeout=None):
            started.append(ctx.left())
            t.now += timeout
            raise urllib.error.URLError(TimeoutError("timed out"))

        live = cdsjob.LiveCds.__new__(cdsjob.LiveCds)
        live.client = self._Api(t, takes)
        live.http, _ = client(hangs, t, budget=budget)
        live.sleep, live.clock, live._last, live.request_month, live.budget = t.sleep, t.clock, None, (lambda request: None), budget
        return live, t, ctx, started

    def test_no_api_call_starts_without_its_timeout_and_the_time_to_end(self):
        import cdsjob

        calls = {
            "status": lambda live: live.status("r1"),
            "find": lambda live: live.find("d", (2024, 3)),
            "submit": lambda live: live.submit("d", {}),
            "download": lambda live: live.download("r1", os.devnull),
        }
        floor = polite.least_reserve(cdsjob.CDS_TIMEOUT_S, cdsjob.CALLS_AFTER_REQUEST)
        for name, call in calls.items():
            with self.subTest(call=name):
                live, t, ctx, _ = self.live(floor - 1)
                with self.assertRaises(polite.RetryLater):
                    call(live)
                self.assertEqual(live.client.calls, [])
                # Control: with a few seconds more (find paces its three calls a second apart), the call is made;
                # a submit needs its own floor (test_ending.py: the save of its request id).
                live, t, ctx, _ = self.live(cdsjob.SUBMIT_FLOOR_S if name == "submit" else floor + 5)
                live.http = unittest.mock.Mock(get=lambda url, dest=None: type("R", (), {"size": None})())
                live.request_month = lambda request: (2024, 3)  # find's job is ours: it ends at the first one
                if name == "download":
                    # Its get_results call is made; the download after it needs the job's whole reserve (below).
                    with self.assertRaises(cdsjob.OutOfTime):
                        call(live)
                else:
                    call(live)
                self.assertGreater(len(live.client.calls), 0)

    def test_the_download_starts_only_with_the_jobs_reserve_left(self):
        # get_results took its whole 60 s since the run last looked at its reserve. A download started then,
        # under the reserve, could end (one timeout later) with too little left for the gate and the write.
        import cdsjob

        for reserve in (era5land.COLLECT_RESERVE_S, c3s_seasonal.COLLECT_RESERVE_S):
            for spare, starts in ((-1.0, False), (0.0, True)):
                with self.subTest(reserve=reserve, spare=spare):
                    live, t, ctx, _ = self.live(reserve + cdsjob.CDS_TIMEOUT_S + spare, takes=cdsjob.CDS_TIMEOUT_S, reserve=reserve)
                    asked = []
                    live.http = unittest.mock.Mock(get=lambda url, dest=None: asked.append(ctx.left()) or type("R", (), {"size": None})())
                    if starts:
                        live.download("r1", os.devnull)
                        self.assertEqual(asked, [reserve])
                    else:
                        with self.assertRaisesRegex(cdsjob.OutOfTime, "was not asked"):
                            live.download("r1", os.devnull)
                        self.assertEqual(asked, [])
                    self.assertEqual(live.client.calls, ["get_results"])

    def test_find_stops_between_its_calls(self):
        # Each call takes its whole 60 s: the list, then one job, and the next no longer fits.
        live, t, ctx, _ = self.live(200.0, takes=60.0)
        with self.assertRaises(polite.RetryLater):
            live.find("d", (2024, 3))
        self.assertEqual(live.client.calls, ["get_jobs", "get_remote"])
        self.assertGreaterEqual(ctx.left(), polite.MIN_FINISH_S)

    def test_the_download_is_gated_after_get_results(self):
        # 181 s left, over the job's 180 s reserve: get_results takes its whole 60 s, and the
        # download that could hang 120 s more (leaving 1 s) is not started.
        with tempfile.TemporaryDirectory() as tmp:
            live, t, ctx, started = self.live(181.0, takes=60.0)
            with self.assertRaises(polite.RetryLater):
                live.download("r1", str(Path(tmp) / "result.nc"))
            self.assertEqual((live.client.calls, started), (["get_results"], []))
            self.assertGreaterEqual(ctx.left(), polite.MIN_FINISH_S)
            self.assertFalse((Path(tmp) / "result.nc").exists())  # nothing half-written


class EveryHttpCallIsBehindAGate(unittest.TestCase):
    """Structure, read from the sources. It catches: a module that starts
    making HTTP calls of its own (urlopen, a requests session, http.client),
    a Lambda job that builds a PoliteClient without `budget=`, a call to the
    CDS client outside LiveCds._call, either gate being removed, a body read
    without the attempt's deadline, a download written straight to `dest`, and
    an Earthdata Login call (or a caller of it) without the budget. It does
    not catch: boto3's calls (S3, Secrets Manager, CloudWatch: their clients'
    timeouts and attempts are awsclient.py's, test_awsclient.py), a library that makes requests behind an attribute read, or an
    HTTP library this list of names doesn't know."""

    #: Who may name an HTTP opener, and why that is inside the rule (or where the README says it is not).
    HTTP_MODULES = {
        "polite": "the gated client itself",
        "imerg": "wraps urlopen as the PoliteClient's opener (the Earthdata token header); every call goes through the client",
        "cdsjob": "the CDS client's requests session; every call goes through LiveCds._call",
        "earthdata": "Earthdata Login's token API, its own 30 s timeout; every call goes through EdlClient.call, gated on the budget the IMERG handlers give it",
        "awsclient": "sends boto3's requests through botocore's own session (_Sender), each body cut at its call's deadline; its docstring cites the urllib3 lines behind boto3's timeouts; the clients it builds are bounded per call by those timeouts and two attempts (test_awsclient.py), and inside lambda_handler.handler no call starts with under one call's worst case of the invocation left (awsclient.invocation, test_aws_gate.py)",
    }
    #: Command line tools: no Lambda context, so no budget (max_retries alone bounds them).
    COMMAND_LINE = {"apan_grid", "verify_copy"}

    def test_only_the_known_modules_name_an_http_opener(self):
        names = re.compile(r"urlopen|build_opener|requests\.(Session|get|post|request)\b|HTTPS?Connection|urllib3|httpx|aiohttp")
        found = {stem for stem, src in job_sources().items() if names.search(src)}
        self.assertEqual(found, set(self.HTTP_MODULES))

    def test_every_lambda_job_builds_its_client_with_a_budget(self):
        import ast

        built = 0
        for stem, src in job_sources().items():
            if stem == "polite" or stem in self.COMMAND_LINE:
                continue
            for node in ast.walk(ast.parse(src)):
                if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "PoliteClient":
                    built += 1
                    with self.subTest(module=stem, line=node.lineno):
                        self.assertIn("budget", {k.arg for k in node.keywords})
        self.assertGreaterEqual(built, 6)  # control: the scan finds the clients

    def test_the_client_gates_every_first_attempt(self):
        import inspect

        src = inspect.getsource(polite.PoliteClient.get)
        self.assertLess(src.index("self.budget.fits(self.timeout + self._pace_wait())"), src.index("while True"))  # the pacing pause counted: nothing else lies between the look and the request
        self.assertEqual(src.count("self.budget.fits("), 1)

    def test_the_client_reads_every_body_against_the_attempts_deadline(self):
        import inspect

        get = inspect.getsource(polite.PoliteClient.get)
        stream = inspect.getsource(polite.PoliteClient._stream)
        for src in (get, stream):
            self.assertNotRegex(src, r"res\.read\(")  # read(n) waits inside http.client until a slow body has filled n
        self.assertIn("deadline = self._attempt_deadline()", get)
        self.assertLess(get.index("self._attempt_deadline()"), get.index("self.opener("))  # counted from the attempt's start
        self.assertEqual(get.count("read_chunks(res, deadline,") + stream.count("read_chunks(res, deadline,"), 2)  # in memory and to a file
        self.assertIn("except AttemptDeadline", get)
        # The same deadline is over the status line and headers: the opener is called inside `within`, and the
        # default opener and the two modules that open on their own behalf read through the deadline's reader.
        self.assertIn("with within(deadline, self.clock), self.opener(req, timeout=self.timeout) as res:", get)
        self.assertIs(polite.PoliteClient().opener, polite.urlopen)
        self.assertIn("with polite.within(deadline, self.clock), self.opener(", inspect.getsource(__import__("earthdata").EdlClient.call))
        for module in ("earthdata", "imerg"):
            self.assertNotIn("urllib.request.urlopen\n", inspect.getsource(__import__(module)).replace("urllib.request.urlopen's shape", ""))
            self.assertIn("or polite.urlopen", inspect.getsource(__import__(module)))
        chunks = inspect.getsource(polite.read_chunks)
        self.assertLess(chunks.index("raise AttemptDeadline"), chunks.index("chunk = read(size)"))  # looked at before every read
        self.assertIn("sock.settimeout(min(timeout, left))", chunks)  # and the read in flight ends there too
        # The socket is looked up before each read, inside the loop: http.client closes it with a body's last bytes,
        # and one kept from before the first read is a closed socket by the last turn (OSError 9 on every whole body).
        self.assertLess(chunks.index("while True"), chunks.index("sock = _socket_of(res)"))
        self.assertEqual(chunks.count("_socket_of(res)"), 1)
        self.assertIn("fileno() < 0", inspect.getsource(polite._socket_of))
        # Reading the source can't show that a real body completes: these loopback tests are the guard for the loop.
        import test_earthdata

        for module in (test_polite, test_earthdata):
            names = [n for n in dir(module.RealSocketsThatComplete) if n.startswith("test_")]
            self.assertGreaterEqual(len(names), 3, module.__name__)
            self.assertIn("ThreadingHTTPServer", inspect.getsource(test_polite.loopback))
        self.assertIn('"read1"', chunks)

    def test_the_attempts_deadline_follows_every_products_reserve(self):
        # From each reserve exactly, a body has one timeout and leaves what the reserve holds besides a request;
        # from the Lambda's whole time, it has everything down to that.
        for product, (module, name) in REQUEST_RESERVES.items():
            reserve = getattr(module, name)
            for left in (reserve, lambda_timeout_s()):
                with self.subTest(product=product, left=left):
                    t = FakeTime()
                    c, _ = client(FakeServer(), t, budget=polite.Budget(Deadline(t, left), reserve))
                    allowed = c._attempt_deadline() - t.now
                    self.assertEqual(allowed, max(TIMEOUT, left - (reserve - TIMEOUT)))
                    self.assertGreaterEqual(left - allowed, polite.MIN_FINISH_S)
        # CHIRPS, the one product with files large enough to matter: 350 MiB took 37 s; a run that starts a file with
        # the Lambda's time has over ten times that, and one that starts at the reserve three times.
        t = FakeTime()
        c, _ = client(FakeServer(), t, budget=polite.Budget(Deadline(t, lambda_timeout_s()), chirps_final.DOWNLOAD_RESERVE_S))
        self.assertGreaterEqual(c._attempt_deadline() - t.now, 10 * 37)
        # At the floor (a request between a job's gates): one timeout.
        c, _ = client(FakeServer(), t, budget=polite.Budget(Deadline(t, polite.least_reserve(TIMEOUT)), 240.0))
        self.assertEqual(c._attempt_deadline() - t.now, TIMEOUT)
        self.assertIsNone(client(FakeServer(), budget=polite.Budget(None, 240.0))[0]._attempt_deadline())  # a command line run

    def test_a_download_reaches_dest_only_by_rename(self):
        import inspect

        get = inspect.getsource(polite.PoliteClient.get)
        self.assertNotRegex(get, r"open\(")
        self.assertNotIn("dest", inspect.getsource(polite.PoliteClient._stream))  # it is handed the part, never dest
        self.assertIn('part = None if dest is None else f"{dest}.part"', get)
        self.assertEqual(get.count("os.replace(part, dest)"), 1)
        self.assertLess(get.index("if not short:"), get.index("os.replace(part, dest)"))  # only a whole body is renamed
        self.assertRegex(get, r"finally:\n(\s*#.*\n)*\s*if part is not None:\n\s*discard\(part\)")  # every way out removes the part
        # And no job writes a response's body to a file itself: `dest=` is the one way.
        for stem, src in job_sources().items():
            if stem != "polite":
                with self.subTest(module=stem):
                    self.assertNotRegex(src, r"\.write\((r|res|resp|response)\.(body|read)")

    def test_every_earthdata_login_call_is_gated_on_the_budget(self):
        import ast
        import inspect

        import earthdata

        call = inspect.getsource(earthdata.EdlClient.call)
        self.assertLess(call.index("self.budget.fits(self.timeout)"), call.index("self.opener("))
        self.assertLess(call.index("self._pace()"), call.index("self.budget.fits(self.timeout)"))  # pacing is time spent too
        self.assertNotRegex(call, r"res\.read\(")
        self.assertIn("polite.read_chunks(res, deadline,", call)
        # One way to the network in the module, and every method goes through it.
        self.assertEqual(inspect.getsource(earthdata).count("self.opener("), 1)
        # Every caller on the way from a Lambda handler hands the budget on.
        passed = 0
        for stem, src in job_sources().items():
            for node in ast.walk(ast.parse(src)):
                if not isinstance(node, ast.Call):
                    continue
                f = node.func
                name = f.attr if isinstance(f, ast.Attribute) else f.id if isinstance(f, ast.Name) else None
                if name in ("EdlClient", "_live_token") or (name == "resolve" and isinstance(f, ast.Attribute) and isinstance(f.value, ast.Name) and f.value.id == "earthdata"):
                    passed += 1
                    with self.subTest(module=stem, line=node.lineno, call=name):
                        self.assertIn("budget", {k.arg for k in node.keywords})
        self.assertGreaterEqual(passed, 4)  # control: earthdata's own client, imerg's resolve, and each handler's _live_token
        # The handlers build that budget from their context before the token is got.
        for module in (imerg, imerg_final):
            src = inspect.getsource(module.handle)
            self.assertLess(src.index("budget = chirps_final.Budget(context, REQUEST_RESERVE_S, CALLS_AFTER_REQUEST)"), src.index("_live_token("))

    def test_every_call_to_the_cds_client_goes_through_the_gated_call(self):
        import ast
        import inspect

        import cdsjob

        self.assertIn("fits(CDS_TIMEOUT_S)", inspect.getsource(cdsjob.LiveCds._call))
        tree = ast.parse(inspect.getsource(cdsjob))
        cls = next(n for n in ast.walk(tree) if isinstance(n, ast.ClassDef) and n.name == "LiveCds")

        def uses_client(node) -> bool:
            return any(isinstance(n, ast.Attribute) and n.attr == "client" and isinstance(n.value, ast.Name) and n.value.id == "self" for n in ast.walk(node))

        gated = 0
        for fn in (n for n in cls.body if isinstance(n, ast.FunctionDef) and n.name != "__init__"):
            inside = set()
            for call in ast.walk(fn):
                if isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute) and call.func.attr == "_call":
                    for arg in call.args:
                        if isinstance(arg, ast.Lambda):
                            inside |= {id(n) for n in ast.walk(arg)}
            for n in ast.walk(fn):
                if isinstance(n, ast.Attribute) and uses_client(n) and n.attr == "client":
                    with self.subTest(method=fn.name, line=n.lineno):
                        self.assertIn(id(n), inside, "self.client used outside a lambda handed to self._call")
                    gated += 1
        self.assertGreaterEqual(gated, 5)  # control: submit, status, find's two, download
        # And the client is built with the timeout the gate counts.
        self.assertIn("timeout=CDS_TIMEOUT_S", inspect.getsource(cdsjob.LiveCds.__init__))


if __name__ == "__main__":
    unittest.main()
