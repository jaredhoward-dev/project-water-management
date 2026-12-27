"""awsclient.py's gate and body deadline: a job's AWS calls inside the Lambda's
time as a whole (the per-call bound is test_awsclient.py's).

- the gate's arithmetic, and what it does not hold back (`overrun_s`);
- no call, and no page of a listing, starts with under GATE_S left; outside
  an invocation nothing is gated;
- an ending that runs out of time: the lease is left to expire (and the
  block's own error is not masked), the metric is skipped with a warning;
- a daily run cut mid-upload by the gate ends as a plain RetryLater with no
  manifest, and the next run, once the leases have expired, ends in exactly
  the copy an uninterrupted run makes (fakes3.FakeS3, a fake clock);
- a get_object body that trickles from a loopback endpoint (a piece every
  5 ms, a body that would take half an hour) is cut at its deadline by
  shutting its socket down, whatever the read then makes of it, and its
  connection is closed, not reused; a body that arrives whole is returned and
  its connection used again. Asserted from the cut the body recorded, the
  bytes the endpoint never got to send and the connections it counted, not
  from a stopwatch.

No AWS, no credentials: FakeS3, made-up keys, loopback only.

    ingest/.venv/bin/python -m unittest test_aws_gate   (from ingest/)
"""

import gzip
import json
import os
import socket
import sys
import threading
import time
import unittest
import unittest.mock
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE / "fixtures"))
sys.path.insert(0, str(HERE / "fixtures" / "chirps"))

import awsclient  # noqa: E402
import cloudwatch  # noqa: E402
import lambda_handler  # noqa: E402
import lease  # noqa: E402
import manifest  # noqa: E402
import polite  # noqa: E402
import zarrstore  # noqa: E402
from fakes3 import FakeS3  # noqa: E402
from test_awsclient import call_s, offline_env  # noqa: E402
from test_chirps_final import TODAY, Clock, Context, Opener  # noqa: E402


class Left:
    """A Lambda context with a settable time left."""

    def __init__(self, seconds: float):
        self.seconds = seconds

    def get_remaining_time_in_millis(self):
        return int(self.seconds * 1000)


class TheArithmetic(unittest.TestCase):
    def test_the_gate_is_one_calls_worst_case(self):
        self.assertEqual(awsclient.GATE_S, call_s(1))
        # A healthy ending runs whole from what every job keeps to end cleanly.
        self.assertLessEqual(awsclient.GATE_S, polite.MIN_FINISH_S)

    def test_what_the_gate_does_not_hold_back_is_stated(self):
        self.assertEqual(set(awsclient.ADDRESSES_SEEN), {"s3", "cloudwatch", "secretsmanager"})
        for service, n in awsclient.ADDRESSES_SEEN.items():
            with self.subTest(service=service):
                self.assertEqual(awsclient.overrun_s(service), call_s(n) - awsclient.GATE_S)
        # The numbers the docstring and README give.
        self.assertEqual([awsclient.overrun_s(s) for s in ("s3", "cloudwatch", "secretsmanager")], [4.0, 8.0, 20.0])

    def test_the_refusals_are_retry_laters(self):
        # lambda_handler.handler re-raises them as a plain RetryLater, which the backfill state machine retries.
        self.assertTrue(issubclass(awsclient.NotCalled, polite.RetryLater))
        self.assertTrue(issubclass(awsclient.BodyTooSlow, polite.RetryLater))


class TheGate(unittest.TestCase):
    def setUp(self):
        self.s3 = FakeS3()
        self.mirror = zarrstore.Mirror.from_url("s3://mirror", s3_client=self.s3)
        self.s3.objects[("mirror", "a.json")] = b"{}"

    def test_no_call_starts_with_under_the_gate_left(self):
        ctx = Left(awsclient.GATE_S - 0.5)
        with awsclient.invocation(ctx):
            for what, call in [
                ("get", lambda: self.mirror.read_json("a.json")),
                ("put", lambda: self.mirror.write_json("b.json", {})),
                ("delete", lambda: self.mirror.client.delete_object(Bucket="mirror", Key="a.json")),
                ("list", lambda: self.mirror._list("")),
            ]:
                with self.subTest(call=what), self.assertRaisesRegex(awsclient.NotCalled, "was not called: 28 s of this invocation is left"):
                    call()
        self.assertEqual(self.s3.calls, [])
        self.assertEqual(self.s3.keys("mirror"), ["a.json"])

    def test_the_control_a_call_at_the_gate_is_made(self):
        with awsclient.invocation(Left(awsclient.GATE_S)):
            self.assertEqual(self.mirror.read_json("a.json"), {})
            self.assertEqual(self.mirror._list(""), ["a.json"])
        self.assertEqual(self.s3.calls, [("get", "a.json")])

    def test_outside_an_invocation_nothing_is_gated(self):
        self.assertIsNone(awsclient.time_left())
        self.assertEqual(self.mirror.read_json("a.json"), {})
        with awsclient.invocation(None):  # a command line run: no context
            self.assertEqual(self.mirror.read_json("a.json"), {})

    def test_the_gate_ends_with_the_invocation(self):
        with awsclient.invocation(Left(1)):
            self.assertFalse(awsclient.fits())
        self.assertTrue(awsclient.fits())

    def test_each_page_of_a_listing_is_a_call(self):
        ctx = Left(900)

        class Pages:
            exceptions = FakeS3.exceptions

            def get_paginator(self, name):
                class P:
                    def paginate(self, **_):
                        yield {"Contents": [{"Key": "one"}]}
                        ctx.seconds = 5  # the first page used the time up
                        yield {"Contents": [{"Key": "two"}]}

                return P()

        mirror = zarrstore.S3Mirror(Pages(), "mirror", "")
        with awsclient.invocation(ctx), self.assertRaisesRegex(awsclient.NotCalled, "list_objects_v2"):
            mirror._list("")

    def test_a_client_is_wrapped_once_and_keeps_its_own_attributes(self):
        self.assertIs(awsclient.gated(self.mirror.client, "s3"), self.mirror.client)
        self.assertIs(self.mirror.client.exceptions, FakeS3.exceptions)
        with offline_env():
            c = awsclient.client("s3")
            self.assertIsInstance(c, awsclient.Gated)
            self.assertEqual(c.meta.config.read_timeout, awsclient.READ_TIMEOUT_S)
            self.assertNotIsInstance(awsclient.operator_client("s3"), awsclient.Gated)  # no deadline, no gate


class AnEndingOutOfTime(unittest.TestCase):
    def setUp(self):
        self.s3 = FakeS3()
        self.mirror = zarrstore.Mirror.from_url("s3://mirror", s3_client=self.s3)
        self.clock = Clock()

    def test_a_lease_that_cannot_be_released_is_left_to_expire(self):
        ctx = Left(900)
        key = ("mirror", lease.lease_key("rnl"))
        with awsclient.invocation(ctx), self.assertLogs("ingest", level="WARNING") as logs:
            with lease.hold(self.mirror, "rnl", self.clock):
                ctx.seconds = 10
        self.assertTrue(any("rnl lease was not released and is left to expire" in r.getMessage() for r in logs.records))
        held = json.loads(self.s3.objects[key])
        self.assertEqual(held["expires"], self.clock() + lease.LEASE_SECONDS)
        self.assertEqual([c for c in self.s3.calls if c[0] == "delete"], [])
        # Still held until then, and taken over after: what a killed run leaves.
        with self.assertRaises(lease.MirrorBusy):
            with lease.hold(self.mirror, "rnl", self.clock):
                pass
        self.clock.t += lease.LEASE_SECONDS + 1
        with lease.hold(self.mirror, "rnl", self.clock) as owner:
            self.assertEqual(json.loads(self.s3.objects[key])["owner"], owner)
        self.assertNotIn(key, self.s3.objects)

    def test_the_blocks_own_error_is_not_masked(self):
        ctx = Left(900)
        with awsclient.invocation(ctx), self.assertLogs("ingest", level="WARNING"), self.assertRaisesRegex(ValueError, "the job's own"):
            with lease.hold(self.mirror, "rnl", self.clock):
                ctx.seconds = 10
                raise ValueError("the job's own")

    def test_the_metric_is_skipped_with_a_warning(self):
        sent = []

        class CloudWatch:
            def put_metric_data(self, **kw):
                sent.append(kw["MetricData"][0]["MetricName"])

        sink = cloudwatch.CloudWatchSink(client=CloudWatch())
        with awsclient.invocation(Left(awsclient.GATE_S - 1)), self.assertLogs("ingest", level="WARNING") as logs:
            sink.publish("rnl", 3)
            sink.publish_metric("EarthdataTokenDaysLeft", "imerg_late", 9)
        self.assertEqual(sent, [])
        self.assertEqual(sum("skipped" in r.getMessage() for r in logs.records), 2)
        with awsclient.invocation(Left(awsclient.GATE_S)):  # the control
            sink.publish("rnl", 3)
            sink.publish_metric("EarthdataTokenDaysLeft", "imerg_late", 9)
        self.assertEqual(sent, [cloudwatch.METRIC, "EarthdataTokenDaysLeft"])

    def test_the_handlers_lag_and_answer_are_best_effort(self):
        metrics = cloudwatch.LocalSink()
        with awsclient.invocation(Left(5)), self.assertLogs("ingest", level="WARNING") as logs:
            self.assertIsNone(lambda_handler._publish_lag(self.mirror, "rnl", metrics, TODAY))
            out = lambda_handler._result({"product": "rnl", "mode": "monthly"}, "live", self.mirror, {"files": []}, None)
        self.assertEqual(metrics.published, [])
        self.assertEqual((out["revision"], out["finalThrough"], out["lagDays"]), (None, None, None))
        self.assertEqual(len(logs.records), 2)
        self.assertEqual(self.s3.calls, [])


class CutShortS3(FakeS3):
    """FakeS3 on which the invocation's time runs down to 20 s as the first chunk goes up."""

    def __init__(self, clock):
        super().__init__()
        self.clock = clock
        self.context = None

    def put_object(self, Bucket, Key, Body, **kw):
        out = super().put_object(Bucket, Key, Body, **kw)
        if self.context is not None and "/c/" in Key:
            self.clock.t = self.context.deadline - 20
            self.context = None
        return out


class ARunCutShortResumes(unittest.TestCase):
    """The daily rnl run through lambda_handler.handler into FakeS3."""

    def run_job(self, s3, clock, context):
        with unittest.mock.patch.dict(os.environ, {"MIRROR_URL": "s3://mirror", "FEED_SOURCE": "live"}):
            metrics = cloudwatch.LocalSink()
            out = lambda_handler.handler({"product": "rnl", "mode": "monthly"}, context, s3_client=s3, opener=Opener(clock), metrics=metrics, clock=clock, sleep=clock.sleep, today=lambda: TODAY)
            return out, metrics

    def test_a_run_the_gate_stops_mid_upload_is_finished_by_the_next(self):
        # The control: the same run, never short of time.
        whole_clock = Clock()
        whole = FakeS3()
        whole_out, _ = self.run_job(whole, whole_clock, Context(whole_clock, 900))
        self.assertTrue(whole_out["files"])

        clock = Clock()
        s3 = CutShortS3(clock)
        s3.context = Context(clock, 900)
        with self.assertLogs("ingest", level="WARNING") as logs, self.assertRaises(polite.RetryLater) as caught:
            self.run_job(s3, clock, s3.context)
        self.assertIs(type(caught.exception), polite.RetryLater)  # the name that leaves the Lambda
        self.assertIsInstance(caught.exception.__cause__, awsclient.NotCalled)
        text = "\n".join(r.getMessage() for r in logs.records)
        self.assertIn("rnl lease was not released and is left to expire", text)
        self.assertIn("chc request slot was not released and is left to expire", text)
        self.assertIn(f"{cloudwatch.METRIC} not published", text)
        # What it left: a chunk, no manifest, both leases; nothing was called once under the gate.
        cut = s3.calls.index(next(c for c in s3.calls if c[0] == "put" and "/c/" in c[1]))
        self.assertEqual(s3.calls[cut + 1 :], [])
        self.assertNotIn("rnl/manifest.json", s3.keys("mirror"))
        self.assertIn(lease.lease_key("rnl"), s3.keys("mirror"))
        self.assertIn(lease.host_slot_key("chc"), s3.keys("mirror"))

        # The next run, the product's lease not yet expired: busy, quietly, the copy untouched
        # (it waits out CHC's slot, which expires with the dead run's deadline, and gives it back).
        copy = lambda: {k: v for (b, k), v in s3.objects.items() if not k.startswith("ingest-state/hosts/")}  # noqa: E731
        before = copy()
        clock.t += 60
        out, _ = self.run_job(s3, clock, Context(clock, 900))
        self.assertIn("rnl lease", out["busy"])
        self.assertEqual(copy(), before)

        # And once they have: the whole copy, as the uninterrupted run made it.
        clock.t += lease.LEASE_SECONDS + 1
        out, metrics = self.run_job(s3, clock, Context(clock, 900))
        self.assertEqual([(f["url"], f["outcome"]) for f in out["files"]], [(f["url"], f["outcome"]) for f in whole_out["files"]])
        self.assertEqual(out["finalThrough"], whole_out["finalThrough"])
        self.assertEqual(len(metrics.published), 1)
        # Every chunk and zarr.json: the same keys and the same values (a chunk is gzip, whose header carries the time it was made).
        opened = lambda k, v: gzip.decompress(v) if "/c/" in k else v  # noqa: E731
        data = lambda fake: {k: opened(k, v) for (b, k), v in fake.objects.items() if not k.startswith("ingest-state/") and not k.endswith("manifest.json")}  # noqa: E731
        self.assertTrue(any("/c/" in k for k in data(whole)))
        self.assertEqual(data(s3), data(whole))
        mine, theirs = manifest.read(zarrstore.Mirror.from_url("s3://mirror", s3_client=s3), "rnl"), manifest.read(zarrstore.Mirror.from_url("s3://mirror", s3_client=whole), "rnl")
        self.assertEqual([(f["url"], f["valuesSha256"]) for f in mine["files"]], [(f["url"], f["valuesSha256"]) for f in theirs["files"]])
        self.assertNotIn(lease.lease_key("rnl"), s3.keys("mirror"))
        self.assertNotIn(lease.host_slot_key("chc"), s3.keys("mirror"))


class ABodyThatTrickles(unittest.TestCase):
    """A loopback endpoint that answers each get_object's headers at once and
    then sends the body `piece` bytes every `every` seconds (both read from
    `seen` before each request, so a test can change them) until the body is
    out or the client hangs up. It keeps a connection open for the next
    request, and counts connections and requests. A body nobody has cut
    after GIVE_UP_S is dropped mid-way, so a client that does not cut fails
    its test (`gave_up`) instead of hanging it; nothing is asserted on that time."""

    #: A trickled body's length: at 10 bytes every 5 ms it would take over half an hour, so only a cut ends its read.
    ENDLESS = 4_000_000
    LENGTH = 4000
    GIVE_UP_S = 8.0

    def endpoint(self, piece: int, every: float, length: int):
        stop = threading.Event()
        listener = socket.create_server(("127.0.0.1", 0))
        listener.settimeout(0.1)
        seen = {"sent": 0, "hung_up": False, "requests": 0, "connections": 0, "gave_up": False, "piece": piece, "every": every, "length": length}
        threads = []

        def serve(conn):
            with conn:
                conn.settimeout(5)
                try:
                    while not stop.is_set():
                        if not conn.recv(65536):
                            return
                        seen["requests"] += 1
                        length, piece, every = seen["length"], seen["piece"], seen["every"]
                        conn.sendall(f'HTTP/1.1 200 OK\r\nContent-Length: {length}\r\nContent-Type: binary/octet-stream\r\nETag: "made-up"\r\n\r\n'.encode())
                        seen["sent"] = 0
                        started = time.monotonic()
                        while seen["sent"] < length and not stop.is_set():
                            if time.monotonic() - started > self.GIVE_UP_S:
                                seen["gave_up"] = True
                                return
                            n = min(piece, length - seen["sent"])
                            conn.sendall(b"x" * n)
                            seen["sent"] += n
                            if seen["sent"] < length:
                                stop.wait(every)
                except OSError:
                    seen["hung_up"] = True

        def accept():
            while not stop.is_set():
                try:
                    conn, _ = listener.accept()
                except TimeoutError:
                    continue
                except OSError:
                    return
                seen["connections"] += 1
                threads.append(threading.Thread(target=serve, args=(conn,), daemon=True))
                threads[-1].start()

        thread = threading.Thread(target=accept, daemon=True)
        thread.start()

        def join():
            thread.join(5)
            for t in threads:
                t.join(5)

        self.addCleanup(listener.close)
        self.addCleanup(join)
        self.addCleanup(stop.set)
        return f"http://127.0.0.1:{listener.getsockname()[1]}", seen

    def trickle(self):
        # A piece every 5 ms: a tenth of the 50 ms socket timeout the first version cut to, which such a
        # stream never reaches (each piece restarts a socket timeout), and far inside the 6 s read timeout.
        return self.endpoint(piece=10, every=0.005, length=self.ENDLESS)

    def cut_by_the_client(self, seen):
        self.assertLess(seen["sent"], self.ENDLESS)  # the endpoint never got to send the rest
        self.assertFalse(seen["gave_up"], "the read ended only when the endpoint dropped the body: nothing cut it")

    def no_timer_is_left(self):
        self.assertEqual([t for t in threading.enumerate() if isinstance(t, threading.Timer) and not t.finished.is_set()], [])

    def test_a_trickled_body_is_cut_at_its_deadline(self):
        url, seen = self.trickle()
        with offline_env(), unittest.mock.patch.object(awsclient, "BODY_S", 0.4):
            mirror = zarrstore.S3Mirror(awsclient.client("s3", endpoint_url=url), "bucket", "")
            got = mirror.client.get_object(Bucket="bucket", Key="chunk")
            body = got["Body"]
            self.assertIsInstance(body, awsclient.BoundedBody)
            with self.assertRaisesRegex(awsclient.BodyTooSlow, "still arriving"):
                body.read()
        self.assertTrue(body.cut)
        self.assertEqual(seen["requests"], 1)  # the body's read is not retried
        self.cut_by_the_client(seen)
        self.no_timer_is_left()

    def test_a_cut_connection_is_not_used_again(self):
        url, seen = self.trickle()
        with offline_env(), unittest.mock.patch.object(awsclient, "BODY_S", 0.4):
            c = awsclient.client("s3", endpoint_url=url)
            body = c.get_object(Bucket="bucket", Key="chunk")["Body"]
            raw = body._raw_stream
            connection = raw._connection
            self.assertIsNotNone(connection.sock)
            with self.assertRaises(awsclient.BodyTooSlow):
                body.read()
            self.cut_by_the_client(seen)
            # Closed, not parked open in the pool (urllib3 opens a new socket for a connection whose `sock` is None).
            self.assertIsNone(connection.sock)
            self.assertTrue(raw.closed)
            seen.update(piece=self.LENGTH, every=0, length=self.LENGTH)
            again = c.get_object(Bucket="bucket", Key="chunk")["Body"]
            self.assertEqual(again.read(), b"x" * self.LENGTH)
        self.assertFalse(again.cut)
        self.assertEqual((seen["requests"], seen["connections"]), (2, 2))  # the second request came on a new connection
        self.no_timer_is_left()

    def test_the_same_through_the_mirrors_read(self):
        url, seen = self.trickle()
        with offline_env(), unittest.mock.patch.object(awsclient, "BODY_S", 0.4):
            mirror = zarrstore.S3Mirror(awsclient.client("s3", endpoint_url=url), "bucket", "")
            with self.assertRaises(awsclient.BodyTooSlow):
                mirror.read_json("rnl/manifest.json")
        self.cut_by_the_client(seen)

    def test_inside_an_invocation_the_deadline_is_the_lambdas_end(self):
        url, seen = self.trickle()
        ctx = Left(900)
        with offline_env(), awsclient.invocation(ctx):
            c = awsclient.client("s3", endpoint_url=url)
            body = c.get_object(Bucket="bucket", Key="chunk")["Body"]
            ctx.seconds = awsclient.READ_TIMEOUT_S + 0.3  # the headers came with this left
            with self.assertRaises(awsclient.BodyTooSlow):
                body.read()
        self.assertTrue(body.cut)
        self.cut_by_the_client(seen)

    def test_the_control_a_body_that_arrives_is_read_whole_and_its_connection_used_again(self):
        url, seen = self.endpoint(piece=self.LENGTH, every=0, length=self.LENGTH)
        with offline_env():
            c = awsclient.client("s3", endpoint_url=url)
            for _ in range(2):
                body = c.get_object(Bucket="bucket", Key="chunk")["Body"]
                self.assertEqual(body.read(), b"x" * self.LENGTH)
                self.assertFalse(body.cut)
        self.assertEqual((seen["requests"], seen["connections"]), (2, 1))  # the pool handed the same connection back
        self.no_timer_is_left()

    def test_a_fakes_body_is_read_as_it_is(self):
        s3 = FakeS3()
        s3.objects[("mirror", "a.json")] = b"{}"
        got = zarrstore.S3Mirror(s3, "mirror", "").client.get_object(Bucket="mirror", Key="a.json")
        self.assertNotIsInstance(got["Body"], awsclient.BoundedBody)

    def test_the_socket_is_where_botocore_finds_it(self):
        # BoundedBody reaches the socket by the path botocore's own set_socket_timeout takes, and reads through
        # StreamingBody.read: the pinned botocore still has both.
        import inspect

        import botocore.compat
        from botocore.response import StreamingBody

        self.assertIn("http_response._fp.fp.raw._sock.settimeout(timeout)", inspect.getsource(botocore.compat.set_socket_timeout))
        self.assertIn("set_socket_timeout(self._raw_stream, timeout)", inspect.getsource(StreamingBody.set_socket_timeout))
        self.assertTrue(callable(StreamingBody.read))


class _Stream:
    """A body shaped like botocore's StreamingBody over a socket a test controls:
    `read` waits for the socket to be shut down, then ends as `ending` says."""

    def __init__(self, ending):
        self.ending = ending
        self.down = threading.Event()
        self.shutdowns, self.closed = [], 0
        self._raw_stream = self
        self._connection = None
        self._fp = self.fp = self.raw = self._sock = self

    def set_socket_timeout(self, timeout):
        raise AssertionError("a timeout is not a deadline")

    def shutdown(self, how):
        self.shutdowns.append(how)
        self.down.set()

    def read(self, amt=None):
        if not self.down.wait(5):
            raise AssertionError("the socket was never shut down")
        return self.ending()

    def close(self):
        self.closed += 1


class WhateverTheCutSurfacesAs(unittest.TestCase):
    def cut(self, ending):
        stream = _Stream(ending)
        body = awsclient.BoundedBody(stream, "the chunk")
        with unittest.mock.patch.object(awsclient, "BODY_S", 0.05), self.assertRaisesRegex(awsclient.BodyTooSlow, "the chunk was still arriving"):
            body.read()
        self.assertTrue(body.cut)
        self.assertEqual(stream.shutdowns, [socket.SHUT_RDWR])
        self.assertGreaterEqual(stream.closed, 1)

    def test_a_read_that_returns_what_it_had(self):
        # A read(amt) at end of stream, or a body with no length to check: a partial body must not pass for the whole.
        self.cut(lambda: b"half")

    def test_any_error_at_all(self):
        def raises(error):
            def ending():
                raise error

            return ending

        for error in (OSError("Bad file descriptor"), ValueError("I/O operation on closed file"), TimeoutError("timed out"), RuntimeError("incomplete read")):
            with self.subTest(error=error):
                self.cut(raises(error))

    def test_an_error_before_the_deadline_is_the_reads_own(self):
        class Broken(_Stream):
            def read(self, amt=None):
                raise OSError("reset by peer")

        stream = Broken(None)
        body = awsclient.BoundedBody(stream)
        with self.assertRaisesRegex(OSError, "reset by peer"):
            body.read()
        self.assertFalse(body.cut)
        self.assertEqual(stream.shutdowns, [])
        self.assertEqual([t for t in threading.enumerate() if isinstance(t, threading.Timer) and not t.finished.is_set()], [])


if __name__ == "__main__":
    unittest.main()
