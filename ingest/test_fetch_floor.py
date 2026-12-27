"""The fetch floor holds the writes that must follow (polite.finish_s).

No AWS call starts with under awsclient.GATE_S of the invocation left, so a
request answered at the last moment may leave its job unable to save what it
must: a refusal's marker (or the next run asks a host that said no), a step's
save, the CDS state. The floor is therefore the request's timeout plus the
gate once for each AWS call that must follow (each job's CALLS_AFTER_REQUEST).

Every job is run here into FakeS3 on a fake clock, inside the invocation's
gate. For each request it can make, the test finds, by running the job, the
least time left it starts that request with; then it starts it there, lets it
take its whole timeout, and from the answer on every AWS call takes its worst
case. What must be saved is then looked for in the bucket. No number of the
code's is assumed: a lower floor, one more call before the write or a longer
worst case fails here.

What this does not cover: a month's or a day's chunk writes after a download.
They are many calls, no floor could hold each at its worst case, and the
job's reserve holds their healthy time instead (AFTER_DOWNLOAD_S,
test_time_bounds.py). Nor a request that outlasts its timeout (the name
lookup and each address's connect are not bounded: polite.py).

    ingest/.venv/bin/python -m unittest test_fetch_floor   (from ingest/)
"""

import ast
import datetime as dt
import json
import os
import sys
import types
import unittest
import unittest.mock
import urllib.error
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE / "fixtures"))
sys.path.insert(0, str(HERE / "fixtures" / "chirps"))

import agera5  # noqa: E402
import awsclient  # noqa: E402
import c3s_seasonal  # noqa: E402
import cdsjob  # noqa: E402
import chirps_final  # noqa: E402
import cloudwatch  # noqa: E402
import ecmwf_fixturehttp  # noqa: E402
import ecmwf_forecast  # noqa: E402
import era5land  # noqa: E402
import fakecds  # noqa: E402
import fixturehttp  # noqa: E402
import imerg  # noqa: E402
import imerg_final  # noqa: E402
import imerg_fixture  # noqa: E402
import lambda_handler  # noqa: E402
import nasapower  # noqa: E402
import polite  # noqa: E402
import power_fixture  # noqa: E402
from fakes3 import FakeS3  # noqa: E402
from test_polite import FakeTime  # noqa: E402
from test_time_bounds import Deadline, job_sources, lambda_timeout_s  # noqa: E402

BUCKET = "mirror"
ENV = {"MIRROR_URL": f"s3://{BUCKET}", "FEED_SOURCE": "fixtures"}
#: One AWS call's worst case, which is what the gate holds back.
WORST = awsclient.GATE_S


class SlowS3(FakeS3):
    """FakeS3 whose every call, once `slow`, takes its worst case on the clock `t`."""

    def __init__(self, t=None):
        super().__init__()
        self.t, self.slow = t, False
        self.after: list[tuple[str, str]] = []

    def _spend(self, what, key):
        if self.slow:
            self.t.now += WORST
            self.after.append((what, key))

    def get_object(self, Bucket, Key):
        self._spend("get", Key)
        return super().get_object(Bucket, Key)

    def put_object(self, Bucket, Key, Body, **kw):
        self._spend("put", Key)
        return super().put_object(Bucket, Key, Body, **kw)

    def delete_object(self, Bucket, Key):
        self._spend("delete", Key)
        return super().delete_object(Bucket, Key)

    def json(self, key):
        body = self.objects.get((BUCKET, key))
        return None if body is None else json.loads(body)


class SlowSink(cloudwatch.LocalSink):
    """A metric sink whose calls are AWS calls too."""

    def __init__(self, s3: SlowS3):
        super().__init__()
        self.s3 = s3

    def publish(self, *a):
        self.s3._spend("metric", "lag")
        return super().publish(*a)

    def publish_metric(self, *a):
        self.s3._spend("metric", "other")
        return super().publish_metric(*a)


class Run:
    """What one run at the floor left behind."""

    def __init__(self, s3, asked, error, out):
        self.s3, self.asked, self.error, self.out = s3, asked, error, out


# --- the jobs whose requests go through polite.PoliteClient ----------------------------------------


def refuses(inner, req, timeout):
    raise urllib.error.HTTPError(req.full_url, 403, "Forbidden", ecmwf_fixturehttp._headers({}), None)


def serves(inner, req, timeout):
    return inner(req, timeout=timeout)


def run_http(event: dict, today: dt.date, inner, nth: int, answer, left: float, takes: float | None = None) -> Run:
    """`event` through the Lambda's handler: its `nth` request (from 1) would
    be asked with `left` seconds of the invocation left, takes its timeout
    (or `takes`), then gets `answer`; every AWS call after it is at its worst."""
    t = FakeTime()
    ctx = Deadline(t, left if nth == 1 else 100_000.0)  # nth > 1: the time runs down in the answer before it
    s3 = SlowS3(t)
    n = 0

    def opener(req, timeout=None):
        nonlocal n
        n += 1
        if n == nth:
            # A refusal takes the whole timeout; an answer worth keeping arrives just inside it (at it, the client cuts it).
            t.now += takes if takes is not None else timeout if answer is refuses else timeout - 0.1
            s3.slow = True
            return answer(inner, req, timeout)
        res = inner(req, timeout=timeout)
        if n == nth - 1:
            # A moment more than `left`: at the floor exactly, the answer before would itself be cut (its deadline is what the reserve holds).
            t.now = ctx.ends - left - 0.05
        return res

    error = out = None
    with unittest.mock.patch.dict(os.environ, ENV), unittest.mock.patch.object(polite.log, "warning"), unittest.mock.patch.object(polite.log, "error"), unittest.mock.patch.object(polite.log, "exception"):
        try:
            out = lambda_handler.handler(event, ctx, s3_client=s3, opener=opener, metrics=SlowSink(s3), today=lambda: today, clock=t.clock, sleep=t.sleep)
        except (polite.StopRun, polite.RetryLater) as e:
            error = e
    return Run(s3, n >= nth, error, out)


IMERG_DAY = dt.date(2024, 10, 16)
ECMWF_DAY = dt.date(2026, 10, 27)
POWER_DAY = dt.date(2026, 10, 27)
CHIRPS_DAY = dt.date(2024, 4, 20)
CDS_DAY = dt.date(2024, 4, 20)


def ecmwf_step_requests() -> int:
    """How many requests an ECMWF run on the fixtures makes up to its first step's last field."""
    inner = ecmwf_fixturehttp.EcmwfFixtureOpener()
    run_http({"product": "ecmwf", "mode": "daily"}, ECMWF_DAY, inner, 1, serves, 100_000.0)
    index = [i for i, (url, _) in enumerate(inner.requests) if url.endswith(".index")]
    return index[2]  # the probe, the first step's index and its fields come before the second step's index


def _earthdata():
    return imerg_fixture.FakeEarthdata(latest=IMERG_DAY - dt.timedelta(days=1), final_v07=(imerg_final.RECORD_START, dt.date(1998, 1, 10)))


def _marker(key: str, ends=polite.StopRun):
    def check(case: unittest.TestCase, run: Run):
        case.assertIsInstance(run.error, ends)  # still the refusal, not a RetryLater something would retry
        case.assertIsNotNone(run.s3.json(key), f"no marker: {run.s3.after}")
        case.assertEqual(run.s3.after[0], ("put", key))  # nothing before it

    return check


def _chirps_listing(case, run):
    case.assertIsNone(run.error)
    case.assertEqual(run.out["files"], [])
    case.assertGreater(run.out["pending"], 0)
    case.assertIsNotNone(run.s3.json(chirps_final.state_key("rnl")))


def _ecmwf_step(case, run):
    # The step is held whole: its two objects and the list the finish reads its validators from.
    case.assertIsNone(run.error)
    case.assertEqual((run.out["stopped"], run.out["stepsDone"]), ("deadline", 1))
    case.assertEqual(list(run.s3.json(f"{ecmwf_forecast.work_prefix(ECMWF_DAY)}files.json")), [str(ecmwf_forecast.STEPS[0])])


#: By name: the event, the day, the upstream, which request, its answer, what must be saved, and the job's module.
#: imerg_final's days fetched and not yet written are flushed after the marker: many calls, which no floor holds at
#: their worst (module docstring), so that run ends as RetryLater. The marker is what must be there.
HTTP_CASES = {
    "rnl: the listing": ({"product": "rnl", "mode": "monthly"}, CHIRPS_DAY, fixturehttp.FixtureOpener, 1, serves, _chirps_listing, chirps_final),
    "imerg_late: the search refused": ({"product": "imerg_late", "mode": "recent"}, IMERG_DAY, _earthdata, 1, refuses, _marker(imerg.refused_key()), imerg),
    "imerg_late: a day refused": ({"product": "imerg_late", "mode": "recent"}, IMERG_DAY, _earthdata, 3, refuses, _marker(imerg.refused_key()), imerg),
    "imerg_final: the search refused": ({"product": "imerg_final", "mode": "update"}, IMERG_DAY, _earthdata, 1, refuses, _marker(imerg.refused_key("imerg_final")), imerg_final),
    "imerg_final: a day refused, two unwritten": ({"product": "imerg_final", "mode": "update"}, IMERG_DAY, _earthdata, 4, refuses, _marker(imerg.refused_key("imerg_final"), polite.RetryLater), imerg_final),
    "power_et0: refused": ({"product": "power_et0", "mode": "recent"}, POWER_DAY, lambda: power_fixture.FakePower(latest=POWER_DAY - dt.timedelta(days=3)), 2, refuses, _marker(nasapower.refused_key()), nasapower),
    "ecmwf: the probe refused": ({"product": "ecmwf", "mode": "daily"}, ECMWF_DAY, ecmwf_fixturehttp.EcmwfFixtureOpener, 1, refuses, _marker(ecmwf_forecast.REFUSED_KEY), ecmwf_forecast),
    "ecmwf: a field refused mid-step": ({"product": "ecmwf", "mode": "daily"}, ECMWF_DAY, ecmwf_fixturehttp.EcmwfFixtureOpener, 3, refuses, _marker(ecmwf_forecast.REFUSED_KEY), ecmwf_forecast),
    "ecmwf: a step's last field": ({"product": "ecmwf", "mode": "daily"}, ECMWF_DAY, ecmwf_fixturehttp.EcmwfFixtureOpener, ecmwf_step_requests, serves, _ecmwf_step, ecmwf_forecast),
}


# --- the CDS jobs --------------------------------------------------------------------------------


def _agera5_cds(**kw):
    return fakecds.FakeAgera5Cds(today=CDS_DAY, **kw)


def _era5_cds(**kw):
    return fakecds.FakeCds(today=CDS_DAY, **kw)


def _c3s_cds(**kw):
    return fakecds.FakeC3sCds(today=CDS_DAY, **kw)


CDS_JOBS = {"era5l": (era5land, _era5_cds, "months"), "agera5_et0": (agera5, _agera5_cds, "months"), "c3s": (c3s_seasonal, _c3s_cds, "requests")}


def run_cds(product: str, s3: SlowS3, fake, left: float, api: str | None = None) -> Run:
    """One monthly run of a CDS job; its first `api` call is asked with `left` seconds left and takes its whole timeout."""
    module = CDS_JOBS[product][0]
    inv = fakecds.TimedInvocation(fake, left, module.COLLECT_RESERVE_S)
    s3.t, s3.slow, s3.after = inv, False, []
    spend = inv.cds.client._spend

    def timed(what):
        spend(what)
        if what == api and not s3.slow:
            inv.now += cdsjob.CDS_TIMEOUT_S
            s3.slow = True

    inv.cds.client._spend = timed
    now = dt.datetime.combine(CDS_DAY, dt.time(12), dt.UTC).timestamp()
    error = out = None
    with unittest.mock.patch.dict(os.environ, ENV), awsclient.invocation(inv.context), unittest.mock.patch.object(polite.log, "warning"):
        try:
            out = module.handler({"product": product, "mode": "monthly"}, inv.context, s3_client=s3, cds=inv.cds, metrics=SlowSink(s3), today=lambda: CDS_DAY, clock=lambda: now + inv.now)
        except (polite.StopRun, polite.RetryLater) as e:
            error = e
    return Run(s3, api in inv.api, error, out)


def cds_case(product: str, what: str, left: float) -> Run:
    """`what` happens to a call asked with `left` seconds left, after whatever earlier runs it needs."""
    fake_of = CDS_JOBS[product][1]
    s3 = SlowS3()
    if what in ("refused", "failed"):
        fake = fake_of(ready_after=99)
        run_cds(product, s3, fake, 900.0)  # submits
        if what == "refused":
            fake.refuse = 403
        else:
            fake.fail = set(fake.submits)
        return run_cds(product, s3, fake, left, "get_remote")
    if what == "submitted":
        # An empty state first, so the run submits without a search.
        s3.objects[(BUCKET, cdsjob.state_key(product))] = json.dumps({CDS_JOBS[product][2]: {}}).encode()
        return run_cds(product, s3, fake_of(ready_after=99), left, "submit")
    return run_cds(product, s3, fake_of(ready_after=99), left, "get_jobs")


def entries(s3, product):
    return list(s3.json(cdsjob.state_key(product))[CDS_JOBS[product][2]].values())


class TheFloor(unittest.TestCase):
    def least(self, run) -> int:
        """The least whole second left that `run(left)` still makes the request from, found by running it."""
        lo, hi = 0, int(lambda_timeout_s())
        self.assertTrue(run(float(hi)).asked, "not asked even with the Lambda's whole time: the job can never start it")
        while hi - lo > 1:
            mid = (lo + hi) // 2
            lo, hi = (lo, mid) if run(float(mid)).asked else (mid, hi)
        return hi

    def test_every_job_saves_what_it_must_after_a_request_started_at_the_floor(self):
        for name, (event, day, inner, nth, answer, check, module) in HTTP_CASES.items():
            with self.subTest(case=name):
                nth = nth() if callable(nth) else nth
                opener = inner()

                def run(left):
                    return run_http(event, day, opener, nth, answer, left)

                floor = self.least(run)
                self.assertGreaterEqual(floor, polite.least_reserve(polite.PoliteClient().timeout, module.CALLS_AFTER_REQUEST))
                self.assertLessEqual(floor, lambda_timeout_s() / 2)  # the job starts, with time for more than one request
                check(self, run(float(floor)))

    def test_every_cds_job_saves_what_it_must_after_a_call_started_at_the_floor(self):
        for product in CDS_JOBS:
            for what in ("refused", "failed", "submitted", "searched"):
                with self.subTest(product=product, case=what):
                    floor = self.least(lambda left: cds_case(product, what, left))
                    self.assertLessEqual(floor, lambda_timeout_s() / 2)
                    run = cds_case(product, what, float(floor))
                    if what == "refused":
                        self.assertIsInstance(run.error, polite.StopRun)
                        self.assertEqual(run.s3.json(cdsjob.refused_key(product))["status"], 403)
                        continue
                    self.assertIsNone(run.error)
                    if what == "searched" or product == "c3s":  # c3s wants more than one request
                        self.assertEqual(run.out["stopped"], "deadline")  # a clean end, its state saved
                    if what == "failed":
                        self.assertEqual([e["attempts"] for e in entries(run.s3, product)].count(1), 1)
                    elif what == "submitted":
                        self.assertEqual(len([e for e in entries(run.s3, product) if e["requestId"]]), 1)
                    else:  # nothing submitted, and no intent left to search for
                        self.assertEqual([e for e in entries(run.s3, product) if e["requestId"] or e["submittedAt"]], [])

    def test_a_refused_earthdata_login_leaves_its_marker_before_its_metric(self):
        for module, mode in ((imerg, "recent"), (imerg_final, "update")):
            product = module.PRODUCT

            def run(left):
                t = FakeTime()
                ctx, s3, asked = Deadline(t, left), SlowS3(t), []

                def edl(req, timeout=None):
                    asked.append(req.full_url)
                    t.now += timeout
                    s3.slow = True
                    raise urllib.error.HTTPError(req.full_url, 401, "Unauthorized", ecmwf_fixturehttp._headers({}), None)

                secrets = types.SimpleNamespace(get_secret_value=lambda SecretId: {"SecretString": json.dumps({"username": "u", "password": "p"})})
                env = {**ENV, "FEED_SOURCE": "live", "EARTHDATA_TOKEN_SECRET_ARN": "arn:x"}
                error = None
                with unittest.mock.patch.dict(os.environ, env), awsclient.invocation(ctx), unittest.mock.patch.object(polite.log, "error"), unittest.mock.patch.object(polite.log, "warning"):
                    try:
                        module.handle({"product": product, "mode": mode}, ctx, s3_client=s3, metrics=SlowSink(s3), today=lambda: IMERG_DAY, clock=t.clock, sleep=t.sleep, secrets_client=secrets, edl_opener=edl)
                    except (polite.StopRun, polite.RetryLater) as e:
                        error = e
                return Run(s3, bool(asked), error, None)

            with self.subTest(product=product):
                _marker(imerg.refused_key(product))(self, run(float(self.least(run))))

    def test_an_ecmwf_403_after_118_s_leaves_its_marker(self):
        # The case that raised the question: a request started at the floor and refused two seconds before its
        # timeout. The marker is written, so the day's next runs (every 20 minutes) ask nothing.
        floor = polite.least_reserve(120.0, ecmwf_forecast.CALLS_AFTER_REQUEST)
        for nth, left in ((1, floor), (2, ecmwf_forecast.STEP_RESERVE_S), (3, floor)):  # the probe, a step's index (which the step's own reserve gates), a field
            with self.subTest(request=nth):
                run = run_http({"product": "ecmwf", "mode": "daily"}, ECMWF_DAY, ecmwf_fixturehttp.EcmwfFixtureOpener(), nth, refuses, left, takes=118.0)
                self.assertTrue(run.asked)
                _marker(ecmwf_forecast.REFUSED_KEY)(self, run)


class TheNumbers(unittest.TestCase):
    def test_the_floor_is_the_gate_for_each_call(self):
        for calls in (1, 2, 3):
            self.assertEqual(polite.finish_s(calls), calls * awsclient.GATE_S + polite.FINISH_SLACK_S)
            self.assertEqual(polite.least_reserve(60.0, calls), 60.0 + polite.finish_s(calls))
        self.assertEqual(polite.MIN_FINISH_S, polite.finish_s(1))
        with unittest.mock.patch.object(awsclient, "GATE_S", 40.0):  # it follows the gate
            self.assertEqual(polite.MIN_FINISH_S, 40.0 + polite.FINISH_SLACK_S)
        with self.assertRaises(ValueError):
            polite.finish_s(0)
        with self.assertRaises(AttributeError):
            polite.NO_SUCH_NAME

    def test_every_lambda_job_gives_its_budget_its_count(self):
        # Read from the sources: a Budget built from a context names its calls (chirps_final.Budget's default is
        # chirps_final's own, which only lambda_handler, its caller, may lean on).
        built = {}
        for stem, src in job_sources().items():
            for n in ast.walk(ast.parse(src)):
                if isinstance(n, ast.Call) and ast.unparse(n.func).endswith("Budget") and n.args and ast.unparse(n.args[0]) == "context":
                    built[stem] = [ast.unparse(a) for a in n.args[2:]]
        self.assertEqual(
            built,
            {
                "lambda_handler": [],
                "imerg": ["CALLS_AFTER_REQUEST"],
                "imerg_final": ["CALLS_AFTER_REQUEST"],
                "nasapower": ["CALLS_AFTER_REQUEST"],
                "ecmwf_forecast": ["CALLS_AFTER_REQUEST"],
                "cdsjob": ["CALLS_AFTER_REQUEST"],
                "c3s_seasonal": ["cdsjob.CALLS_AFTER_REQUEST"],
            },
        )

    def test_the_one_job_without_an_invocation_makes_no_gated_request(self):
        # cmip6_delta.py is the operator's command line copy: no Lambda context, no polite client, so no floor.
        src = job_sources()["cmip6_delta"]
        self.assertNotIn("PoliteClient", src)
        self.assertNotIn("Budget(", src)
        self.assertNotIn("import cmip6_delta", job_sources()["lambda_handler"])

    def test_an_ecmwf_step_started_at_its_reserve_reaches_its_last_request(self):
        self.assertEqual(ecmwf_forecast.STEP_RESERVE_S - ecmwf_forecast.STEP_WORK_S, polite.least_reserve(polite.PoliteClient().timeout, ecmwf_forecast.CALLS_AFTER_REQUEST))
        self.assertGreater(ecmwf_forecast.STEP_WORK_S, ecmwf_forecast.LIVE_MEMBERS + 1)  # a request a second


if __name__ == "__main__":
    unittest.main()
