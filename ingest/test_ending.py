"""A run's ending: what is best effort and what is not (awsclient.py, the gate).

- every job publishes its lag and reads the copy for its answer through
  cloudwatch.publish_lag and cloudwatch.answer, which turn a call the gate
  refused into a warning and nulls; read from the sources, so a job that
  calls a sink's `publish` itself, or a new job that skips the helpers,
  fails here;
- the helpers catch the gate's refusals and nothing else;
- power_et0 through lambda_handler.handler on a fake clock: its days and
  manifest saved, the ending starting with under awsclient.GATE_S left. The
  run succeeds with null lag fields and warnings, and the next run finds
  everything held; the control, at a comfortable time, publishes the lag;
- a CDS submit starts only if the save of its request id can still start
  inside the gate: one too late is not made, the run ends resumable and the
  next submits once; read from the sources too.

No AWS, no network: fakes3.FakeS3 and the fake POWER.

    ingest/.venv/bin/python -m unittest test_ending   (from ingest/)
"""

import ast
import datetime as dt
import inspect
import json
import os
import sys
import unittest
import unittest.mock
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE / "fixtures"))
sys.path.insert(0, str(HERE / "fixtures" / "chirps"))

import awsclient  # noqa: E402
import cdsjob  # noqa: E402
import cloudwatch  # noqa: E402
import era5land  # noqa: E402
import fakecds  # noqa: E402
import lambda_handler  # noqa: E402
import lease  # noqa: E402
import nasapower  # noqa: E402
import polite  # noqa: E402
from fakes3 import FakeS3  # noqa: E402
from test_chirps_final import Clock, Context  # noqa: E402
from test_time_bounds import job_sources  # noqa: E402

#: The day the fake CDS runs are made on (test_era5land.py's).
CDS_TODAY = dt.date(2024, 4, 20)

#: Every module that runs a product in the Lambda, and the products it runs.
JOBS = {
    "lambda_handler": "rnl, sat",
    "cdsjob": "era5l, agera5_et0 (era5land.py and agera5.py hand it their spec)",
    "c3s_seasonal": "c3s",
    "imerg": "imerg_late",
    "imerg_final": "imerg_final",
    "nasapower": "power_et0",
    "ecmwf_forecast": "ecmwf",
}
#: The modules whose `handle` is cdsjob.handle with their spec.
THROUGH_CDSJOB = {"era5land", "agera5"}


def _calls(tree) -> list[str]:
    """Every call in `tree` as dotted text: `cloudwatch.publish_lag`, `metrics.publish`, `publish`."""
    return [ast.unparse(n.func) for n in ast.walk(tree) if isinstance(n, ast.Call)]


class EveryJobEndsThroughTheHelpers(unittest.TestCase):
    def setUp(self):
        self.trees = {stem: ast.parse(src) for stem, src in job_sources().items()}

    def test_only_the_helper_calls_a_sinks_publish(self):
        for stem, tree in self.trees.items():
            if stem == "cloudwatch":
                continue
            with self.subTest(module=stem):
                direct = [c for c in _calls(tree) if c.endswith(".publish")]
                self.assertEqual(direct, [], f"{stem}.py publishes the lag itself: go through cloudwatch.publish_lag, which is best effort under the gate")

    def test_every_job_publishes_and_answers_through_them(self):
        for stem in JOBS:
            with self.subTest(module=stem):
                calls = _calls(self.trees[stem])
                self.assertIn("cloudwatch.publish_lag", calls)
                self.assertIn("cloudwatch.answer", calls)

    def test_every_job_is_listed(self):
        # A job is a module with a `handle` or `handler` that takes the metric sink.
        found = set()
        for stem, tree in self.trees.items():
            for n in ast.walk(tree):
                if isinstance(n, ast.FunctionDef) and n.name in ("handle", "handler") and "metrics" in [a.arg for a in n.args.args + n.args.kwonlyargs]:
                    found.add(stem)
        self.assertEqual(found - THROUGH_CDSJOB, set(JOBS))
        for stem in THROUGH_CDSJOB:
            with self.subTest(module=stem):
                self.assertIn("cdsjob.handle", _calls(self.trees[stem]))
                self.assertIn(stem, found)

    def test_a_copy_read_in_an_ending_is_inside_a_helper(self):
        # The reads an ending makes (the manifest or the index, for the lag and the answer) sit in the
        # functions that build them; there each is an argument of a helper, never a bare statement.
        reads = {"manifest.read", "read_manifest", "read_index"}
        endings = {"publish", "result", "_result", "_publish_lag", "handle"}
        for stem in JOBS:
            tree = self.trees[stem]
            for fn in (n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name in endings):
                helped = {id(c) for h in ast.walk(fn) if isinstance(h, ast.Call) and ast.unparse(h.func) in ("cloudwatch.publish_lag", "cloudwatch.answer") for c in ast.walk(h)}
                # A nested function handed to a helper by name (lambda_handler's `lag`) counts as inside it.
                named = {a.id for h in ast.walk(fn) if isinstance(h, ast.Call) and ast.unparse(h.func) in ("cloudwatch.publish_lag", "cloudwatch.answer") for a in h.args if isinstance(a, ast.Name)}
                for inner in (n for n in ast.walk(fn) if isinstance(n, ast.FunctionDef) and n.name in named):
                    helped |= {id(c) for c in ast.walk(inner)}
                bare = [ast.unparse(c) for c in ast.walk(fn) if isinstance(c, ast.Call) and ast.unparse(c.func) in reads and id(c) not in helped]
                with self.subTest(module=stem, function=fn.name):
                    self.assertEqual(bare, [], f"{stem}.{fn.name} reads the copy outside cloudwatch.publish_lag / cloudwatch.answer")


class ASubmitsAnswerIsSaved(unittest.TestCase):
    """The CDS submit is the one call whose answer (the request id) must be
    saved for a run to be resumable: lost, the next run submits the same
    request again. So it starts only with its timeout, the gate for each
    state write after it and a margin left (cdsjob.SUBMIT_FLOOR_S). era5l through its handler into
    FakeS3, inside the invocation's gate, on fakecds.TimedInvocation's clock."""

    #: Each API call takes this long: a few seconds past its 60 s timeout, which is per socket read.
    TAKES = cdsjob.CDS_TIMEOUT_S + 4.0

    def test_the_floor_is_the_timeout_the_gate_and_the_state_write(self):
        self.assertEqual(cdsjob.SUBMIT_FLOOR_S, cdsjob.CDS_TIMEOUT_S + polite.finish_s(cdsjob.CALLS_AFTER_REQUEST) + cdsjob.STATE_WRITE_S)
        self.assertGreaterEqual(cdsjob.SUBMIT_FLOOR_S - self.TAKES, cdsjob.CALLS_AFTER_REQUEST * awsclient.GATE_S)
        self.assertGreater(cdsjob.STATE_WRITE_S, self.TAKES - cdsjob.CDS_TIMEOUT_S)
        self.assertGreater(cdsjob.SUBMIT_FLOOR_S, polite.least_reserve(cdsjob.CDS_TIMEOUT_S, cdsjob.CALLS_AFTER_REQUEST))  # more than any other API call's floor

    def test_every_submit_goes_through_it(self):
        # Read from the sources: the only submit to the CDS client is LiveCds.submit's, after the floor;
        # every job's submit is that method's (`r.cds.submit`), and a module that submits is listed here.
        trees = {stem: ast.parse(src) for stem, src in job_sources().items()}
        sites = {stem: sorted(c for c in _calls(tree) if c.endswith(".submit")) for stem, tree in trees.items() if stem != "fakecds"}
        self.assertEqual({k: v for k, v in sites.items() if v}, {"cdsjob": ["r.cds.submit", "self.client.submit"], "c3s_seasonal": ["r.cds.submit"]})
        src = inspect.getsource(cdsjob.LiveCds.submit)
        self.assertEqual(src.count("self.client.submit("), 1)
        self.assertLess(src.index("submit_fits(self.budget)"), src.index("raise OutOfTime"))
        self.assertLess(src.index("raise OutOfTime"), src.index("self._call("))
        self.assertNotIn("self.client.submit(", inspect.getsource(cdsjob).replace(src, ""))

    def run_job(self, s3, fake, after_the_search: float):
        """One era5l run whose search of the account's jobs (the state has no id) leaves `after_the_search` seconds."""
        inv = fakecds.TimedInvocation(fake, self.TAKES + after_the_search, era5land.COLLECT_RESERVE_S, takes=self.TAKES)
        with unittest.mock.patch.dict(os.environ, {"MIRROR_URL": "s3://mirror", "FEED_SOURCE": "fixtures"}), awsclient.invocation(inv.context):
            out = era5land.handler({"product": "era5l", "mode": "monthly"}, inv.context, s3_client=s3, cds=inv.cds, metrics=cloudwatch.LocalSink(), today=lambda: CDS_TODAY)
        return inv, out

    def months(self, s3):
        return json.loads(s3.objects[("mirror", era5land.state_key())])["months"]

    def test_a_submit_whose_id_could_not_be_saved_is_not_made_and_the_next_run_submits_once(self):
        s3, fake = FakeS3(), fakecds.FakeCds(today=CDS_TODAY, ready_after=0)
        # A second under the submit's floor, and still over any other API call's.
        inv, out = self.run_job(s3, fake, cdsjob.SUBMIT_FLOOR_S - 1)
        self.assertEqual((inv.api, fake.submits), (["get_jobs"], []))
        self.assertEqual((out["stopped"], out["submitted"], out["inFlight"]), ("deadline", [], 0))
        (entry,) = self.months(s3).values()
        self.assertEqual((entry["requestId"], entry["submittedAt"]), (None, None))  # resumable: no id, no intent to search for
        # The next run, with time: one submit, its id saved. One in total across both runs.
        inv, out = self.run_job(s3, fake, 600.0)
        self.assertEqual(len(fake.submits), 1)
        self.assertEqual(inv.api.count("submit"), 1)
        (entry,) = self.months(s3).values()
        self.assertEqual(entry["requestId"], out["submitted"][0]["requestId"])

    def test_the_control_at_the_floor_it_submits_once_and_the_id_is_saved(self):
        s3, fake = FakeS3(), fakecds.FakeCds(today=CDS_TODAY, ready_after=0)
        inv, out = self.run_job(s3, fake, cdsjob.SUBMIT_FLOOR_S)
        self.assertEqual((inv.api, len(fake.submits)), (["get_jobs", "submit"], 1))
        self.assertGreaterEqual(inv.left(), awsclient.GATE_S)  # the answer came with the gate's time still left
        (entry,) = self.months(s3).values()
        self.assertEqual(entry["requestId"], out["submitted"][0]["requestId"])
        self.assertIsNotNone(entry["requestId"])


class Left:
    def __init__(self, seconds: float):
        self.seconds = seconds

    def get_remaining_time_in_millis(self):
        return int(self.seconds * 1000)


class TheHelpers(unittest.TestCase):
    def refused(self):
        raise awsclient.NotCalled("s3 get_object was not called")

    def test_a_refused_read_is_a_warning_and_nulls(self):
        sink = cloudwatch.LocalSink()
        with self.assertLogs("ingest", level="WARNING") as logs:
            self.assertIsNone(cloudwatch.publish_lag("rnl", sink, self.refused))
            self.assertEqual(cloudwatch.answer("rnl", self.refused, []), [])
        self.assertEqual(sink.published, [])
        self.assertEqual([r.levelname for r in logs.records], ["WARNING", "WARNING"])
        self.assertIn(f"rnl: {cloudwatch.METRIC} not published: s3 get_object was not called", logs.records[0].getMessage())

    def test_a_body_cut_at_the_lambdas_end_is_the_same(self):
        def cut():
            raise awsclient.BodyTooSlow("the manifest was still arriving")

        with self.assertLogs("ingest", level="WARNING"):
            self.assertIsNone(cloudwatch.answer("rnl", cut))

    def test_any_other_error_is_the_runs(self):
        def broken():
            raise ValueError("a manifest that is not JSON")

        for helper in (lambda: cloudwatch.publish_lag("rnl", cloudwatch.LocalSink(), broken), lambda: cloudwatch.answer("rnl", broken)):
            with self.assertRaisesRegex(ValueError, "not JSON"):
                helper()

    def test_the_control_the_lag_is_published(self):
        sink = cloudwatch.LocalSink()
        self.assertEqual(cloudwatch.publish_lag("rnl", sink, lambda: 3), 3)
        self.assertEqual(cloudwatch.answer("rnl", lambda: {"revision": 1}), {"revision": 1})
        self.assertEqual(sink.published, [("rnl", 3)])

    def test_nothing_to_measure_sends_nothing(self):
        sink = cloudwatch.LocalSink()
        self.assertIsNone(cloudwatch.publish_lag("c3s", sink, lambda: None))
        self.assertEqual(sink.published, [])


TODAY = dt.date(2024, 3, 20)
MANIFEST = f"{nasapower.PRODUCT}/manifest.json"


class ShortAtTheEnd(FakeS3):
    """FakeS3 on which the invocation is down to 20 s once the manifest has been written `after` times."""

    def __init__(self, clock, context, after: int):
        super().__init__()
        self.clock, self.context, self.after = clock, context, after
        self.manifests = 0

    def put_object(self, Bucket, Key, Body, **kw):
        out = super().put_object(Bucket, Key, Body, **kw)
        if Key == MANIFEST:
            self.manifests += 1
            if self.manifests == self.after:
                self.clock.t = self.context.deadline - 20
        return out


class ARunThatSavedItsWorkWithNoTimeLeft(unittest.TestCase):
    def run_job(self, s3, clock, context):
        with unittest.mock.patch.dict(os.environ, {"MIRROR_URL": "s3://mirror", "FEED_SOURCE": "fixtures"}):
            metrics = cloudwatch.LocalSink()
            out = lambda_handler.handler({"product": nasapower.PRODUCT, "mode": "recent"}, context, s3_client=s3, metrics=metrics, clock=clock, sleep=clock.sleep, today=lambda: TODAY)
            return out, metrics

    def manifest(self, s3):
        return json.loads(s3.objects[("mirror", MANIFEST)])

    def test_it_succeeds_with_null_lag_fields_and_the_next_run_resumes_from_what_it_saved(self):
        # The control: the same run with time to spare publishes its lag and names the copy.
        clock = Clock()
        whole = ShortAtTheEnd(clock, None, after=0)
        whole_out, whole_metrics = self.run_job(whole, clock, Context(clock, 900))
        self.assertEqual(whole_out["stopped"], "copied")
        self.assertIsInstance(whole_out["lagDays"], int)
        self.assertEqual(whole_metrics.published, [(nasapower.PRODUCT, whole_out["lagDays"])])
        self.assertIsNotNone(whole_out["prelimThrough"])
        self.assertEqual(whole.manifests, len(whole_out["copied"]))  # the manifest is written after each day

        # The same run, the invocation down to 20 s as its last manifest write lands: all its work is saved.
        clock = Clock()
        context = Context(clock, 900)
        s3 = ShortAtTheEnd(clock, context, after=whole.manifests)
        with self.assertLogs("ingest", level="WARNING") as logs:
            out, metrics = self.run_job(s3, clock, context)
        self.assertLess(context.get_remaining_time_in_millis() / 1000, awsclient.GATE_S)
        self.assertEqual((out["stopped"], out["copied"]), ("copied", whole_out["copied"]))
        self.assertEqual((out["lagDays"], out["revision"], out["prelimThrough"]), (None, None, None))
        self.assertEqual(metrics.published, [])
        text = "\n".join(r.getMessage() for r in logs.records)
        self.assertIn(f"{nasapower.PRODUCT}: {cloudwatch.METRIC} not published", text)
        self.assertIn(f"{nasapower.PRODUCT}: the answer leaves out what the copy holds", text)
        self.assertIn("lease was not released and is left to expire", text)
        # Nothing was called once under the gate, and what was saved is the whole run's.
        last = max(i for i, c in enumerate(s3.calls) if c == ("put", MANIFEST))
        self.assertEqual(s3.calls[last + 1 :], [])
        self.assertEqual([(f["url"], f["valuesSha256"]) for f in self.manifest(s3)["files"]], [(f["url"], f["valuesSha256"]) for f in self.manifest(whole)["files"]])

        # The next run (the lease the first could not release has expired by then: removed here, its
        # clock being the wall's) resumes from that manifest: every day held, none rewritten, the lag published.
        self.assertIn(lease.lease_key(nasapower.PRODUCT), s3.keys("mirror"))
        del s3.objects[("mirror", lease.lease_key(nasapower.PRODUCT))]
        before = self.manifest(s3)
        clock = Clock()
        out, metrics = self.run_job(s3, clock, Context(clock, 900))
        self.assertEqual({c["outcome"] for c in out["copied"]}, {"unchanged"})
        self.assertEqual([c["day"] for c in out["copied"]], [c["day"] for c in whole_out["copied"]])
        self.assertEqual(out["lagDays"], whole_out["lagDays"])
        self.assertEqual(out["prelimThrough"], whole_out["prelimThrough"])
        self.assertEqual(metrics.published, [(nasapower.PRODUCT, whole_out["lagDays"])])
        self.assertEqual([(f["url"], f["valuesSha256"], f["revision"]) for f in self.manifest(s3)["files"]], [(f["url"], f["valuesSha256"], f["revision"]) for f in before["files"]])


if __name__ == "__main__":
    unittest.main()
