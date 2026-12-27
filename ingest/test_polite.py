"""polite.py: pacing, conditional GET, Retry-After, the 403 stop and a connection that can't be opened, all offline.

    ingest/.venv/bin/python -m unittest discover -s ingest
"""

import contextlib
import email.message
import http.client
import io
import socket
import ssl
import sys
import tempfile
import unittest
import unittest.mock
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import polite  # noqa: E402


def headers(**kv):
    h = email.message.Message()
    for k, v in kv.items():
        h[k.replace("_", "-")] = v
    return h


class FakeResponse(io.BytesIO):
    def __init__(self, body=b"", status=200, **hdrs):
        super().__init__(body)
        self.status = status
        self.headers = headers(**hdrs)


class BrokenResponse(FakeResponse):
    """A body that breaks after `body`: http.client's IncompleteRead, a reset, a timeout."""

    def __init__(self, body=b"", error=None, **hdrs):
        super().__init__(body, **hdrs)
        self.error = error or http.client.IncompleteRead(body, 10)

    def read(self, n=-1):
        chunk = super().read(n)
        if chunk:
            return chunk
        raise self.error

    read1 = read  # the client reads one socket read at a time (polite.read_chunks)


class FakeServer:
    """An opener answering from a script: a FakeResponse, (status, headers), an int status, or an
    exception to raise in place of any response (a connection that could not be opened)."""

    def __init__(self, *script):
        self.script = list(script)
        self.requests = []

    def __call__(self, req, timeout=None):
        self.requests.append(req)
        nxt = self.script.pop(0)
        if isinstance(nxt, FakeResponse):
            return nxt
        if isinstance(nxt, BaseException):
            raise nxt
        status, hdrs = nxt if isinstance(nxt, tuple) else (nxt, {})
        raise urllib.error.HTTPError(req.full_url, status, "x", headers(**hdrs), io.BytesIO(b""))


class FakeTime:
    def __init__(self):
        self.now = 1000.0
        self.slept = []

    def clock(self):
        return self.now

    def sleep(self, s):
        self.slept.append(s)
        self.now += s


def client(server, t=None, **kw):
    t = t or FakeTime()
    return polite.PoliteClient(contact="ops@example.com", clock=t.clock, sleep=t.sleep, wall_clock=lambda: 1_700_000_000.0, opener=server, **kw), t


class Pacing(unittest.TestCase):
    def test_requests_are_at_least_min_interval_apart(self):
        server = FakeServer(FakeResponse(b"a"), FakeResponse(b"b"), FakeResponse(b"c"))
        c, t = client(server)
        c.get("https://x/1")
        t.now += 0.25  # work between requests counts towards the gap
        c.get("https://x/2")
        c.get("https://x/3")
        self.assertEqual(t.slept, [0.75, 1.0])

    def test_interval_is_configurable_and_no_wait_when_already_late(self):
        server = FakeServer(FakeResponse(b"a"), FakeResponse(b"b"))
        c, t = client(server, min_interval=5)
        c.get("https://x/1")
        t.now += 7
        c.get("https://x/2")
        self.assertEqual(t.slept, [])


class ConditionalGet(unittest.TestCase):
    def test_sends_validators_and_user_agent(self):
        server = FakeServer(FakeResponse(b"body", ETag='"abc"', Last_Modified="Wed, 27 May 2026 18:19:55 GMT"))
        c, _ = client(server)
        r = c.get("https://x/f.nc", etag='"old"', last_modified="Tue, 26 May 2026 00:00:00 GMT")
        req = server.requests[0]
        self.assertEqual(req.get_header("If-none-match"), '"old"')
        self.assertEqual(req.get_header("If-modified-since"), "Tue, 26 May 2026 00:00:00 GMT")
        self.assertIn("ops@example.com", req.get_header("User-agent"))
        self.assertTrue(req.get_header("User-agent").startswith("water-management-ingest/1 (+https://github.com/"))
        self.assertEqual((r.status, r.body, r.size, r.etag), (200, b"body", 4, '"abc"'))
        self.assertFalse(r.not_modified)

    def test_304_is_a_skip_with_no_body(self):
        for answer in [(304, {"ETag": '"abc"'}), FakeResponse(b"", status=304, ETag='"abc"')]:
            c, _ = client(FakeServer(answer))
            r = c.get("https://x/f.nc", etag='"abc"')
            self.assertTrue(r.not_modified)
            self.assertIsNone(r.body)
            self.assertEqual(r.etag, '"abc"')

    def test_no_validators_no_conditional_headers(self):
        server = FakeServer(FakeResponse(b"x"))
        c, _ = client(server)
        c.get("https://x/f")
        self.assertIsNone(server.requests[0].get_header("If-none-match"))
        self.assertIsNone(server.requests[0].get_header("If-modified-since"))

    def test_user_agent_without_contact(self):
        self.assertEqual(polite.user_agent(None), polite.USER_AGENT)
        self.assertEqual(polite.user_agent("  "), polite.USER_AGENT)

    def test_dest_streams_to_a_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            c, _ = client(FakeServer(FakeResponse(b"0123456789")))
            r = c.get("https://x/f", dest=f"{tmp}/f")
            self.assertIsNone(r.body)
            self.assertEqual(r.size, 10)
            self.assertEqual(Path(f"{tmp}/f").read_bytes(), b"0123456789")


class Refusals(unittest.TestCase):
    def test_403_stops_the_run_and_is_never_retried(self):
        server = FakeServer(403, FakeResponse(b"never reached"))
        c, t = client(server)
        with self.assertRaises(polite.StopRun) as e:
            c.get("https://x/f")
        self.assertEqual(len(server.requests), 1)
        self.assertEqual(len(server.script), 1)
        self.assertEqual(t.slept, [])
        self.assertEqual(e.exception.status, 403)

    def test_retry_after_seconds_is_honoured(self):
        server = FakeServer((429, {"Retry-After": "7"}), (503, {"Retry-After": "2"}), FakeResponse(b"ok"))
        c, t = client(server)
        r = c.get("https://x/f")
        self.assertEqual(r.body, b"ok")
        # 7 s and 2 s waits; the 1 s pacing is already covered after each.
        self.assertEqual(t.slept, [7.0, 2.0])
        self.assertEqual(len(server.requests), 3)

    def test_retry_after_http_date(self):
        server = FakeServer((503, {"Retry-After": "Tue, 14 Nov 2023 22:14:00 GMT"}), FakeResponse(b"ok"))
        c, t = client(server)  # wall clock 1_700_000_000 = 22:13:20 GMT
        c.get("https://x/f")
        self.assertEqual(t.slept, [40.0])

    def test_retry_after_too_long_gives_up(self):
        c, t = client(FakeServer((429, {"Retry-After": "3600"})), max_wait=300)
        with self.assertRaises(polite.RetryLater):
            c.get("https://x/f")
        self.assertEqual(t.slept, [])

    def test_retries_are_bounded_and_back_off_without_retry_after(self):
        server = FakeServer(503, 503, 503)
        c, t = client(server, max_retries=2, default_backoff=10)
        with self.assertRaises(polite.RetryLater):
            c.get("https://x/f")
        self.assertEqual(t.slept, [10.0, 20.0])
        self.assertEqual(len(server.requests), 3)

    def test_each_429_and_503_is_logged_with_its_retry_after(self):
        server = FakeServer((429, {"Retry-After": "7"}), 503, (429, {"Retry-After": " 120 "}), (429, {"Retry-After": "9"}))
        c, t = client(server, max_retries=3, default_backoff=10)
        with self.assertLogs("ingest", level="WARNING") as logs, self.assertRaises(polite.RetryLater) as e:
            c.get("https://x/f.nc")
        self.assertEqual(
            [r.getMessage() for r in logs.records],
            [
                "https://x/f.nc answered HTTP 429 (attempt 1 of 4), Retry-After '7'",
                "https://x/f.nc answered HTTP 503 (attempt 2 of 4), Retry-After absent",
                "https://x/f.nc answered HTTP 429 (attempt 3 of 4), Retry-After '120'",
                "https://x/f.nc answered HTTP 429 (attempt 4 of 4), Retry-After '9'",
            ],
        )
        self.assertEqual(t.slept, [7.0, 20.0, 120.0])
        # The message the backfill execution fails with names what CHC asked for last.
        self.assertEqual(str(e.exception), "https://x/f.nc still answered HTTP 429 after 3 retries (Retry-After '9')")
        self.assertNotIsInstance(e.exception, polite.TruncatedDownload)

    def test_retry_later_says_when_retry_after_was_absent(self):
        c, _ = client(FakeServer(503, 503), max_retries=1, default_backoff=1)
        with self.assertLogs("ingest", level="WARNING"), self.assertRaises(polite.RetryLater) as e:
            c.get("https://x/f")
        self.assertIn("(Retry-After absent)", str(e.exception))

    def test_too_long_a_retry_after_is_named_in_the_message(self):
        c, _ = client(FakeServer((429, {"Retry-After": "3600"})), max_wait=300)
        with self.assertLogs("ingest", level="WARNING"), self.assertRaises(polite.RetryLater) as e:
            c.get("https://x/f")
        self.assertIn("HTTP 429", str(e.exception))
        self.assertIn("Retry-After '3600'", str(e.exception))

    def test_a_wait_past_the_time_budget_gives_up_instead_of_sleeping(self):
        asked = []
        server = FakeServer((429, {"Retry-After": "200"}), FakeResponse(b"ok"))
        c, t = client(server, may_retry=lambda wait: asked.append(wait) or False)
        with self.assertLogs("ingest", level="WARNING"), self.assertRaises(polite.RetryLater) as e:
            c.get("https://x/f")
        self.assertEqual(asked, [320.0])  # the wait and one request timeout (120 s): the attempt after it may hang (test_time_bounds.py)
        self.assertEqual(t.slept, [])
        self.assertEqual(len(server.requests), 1)
        self.assertIn("no time left", str(e.exception))
        self.assertIn("Retry-After '200'", str(e.exception))

    def test_a_wait_the_budget_allows_is_slept(self):
        server = FakeServer((503, {"Retry-After": "5"}), FakeResponse(b"ok"))
        c, t = client(server, may_retry=lambda wait: True)
        with self.assertLogs("ingest", level="WARNING"):
            self.assertEqual(c.get("https://x/f").body, b"ok")
        self.assertEqual(t.slept, [5.0])

    def test_other_errors_raise_without_retry(self):
        server = FakeServer(404)
        c, _ = client(server)
        with self.assertRaises(polite.HttpError) as e:
            c.get("https://x/f")
        self.assertEqual(e.exception.status, 404)
        self.assertEqual(len(server.requests), 1)

    def test_unreadable_retry_after(self):
        self.assertIsNone(polite.retry_after_seconds("soon"))
        self.assertIsNone(polite.retry_after_seconds(None))


class Truncation(unittest.TestCase):
    """A body shorter than its Content-Length, or one that breaks mid-read, is
    retried like a 503 and never handed back as if whole (the 1986-08 backfill)."""

    def test_short_body_is_retried_then_succeeds(self):
        for dest in (False, True):
            with self.subTest(dest=dest), tempfile.TemporaryDirectory() as tmp:
                server = FakeServer(FakeResponse(b"0123", Content_Length="10"), FakeResponse(b"0123456789", Content_Length="10"))
                c, t = client(server, default_backoff=10)
                r = c.get("https://x/f.nc", dest=f"{tmp}/f" if dest else None)
                self.assertEqual(r.size, 10)
                self.assertEqual(len(server.requests), 2)
                self.assertEqual(c.requests, 2)
                self.assertEqual(t.slept, [10.0])  # the backoff; the 1 s pacing is already covered
                if dest:
                    self.assertEqual(Path(f"{tmp}/f").read_bytes(), b"0123456789")  # the short attempt overwritten
                else:
                    self.assertEqual(r.body, b"0123456789")

    def test_always_short_raises_truncated_download_after_max_retries(self):
        server = FakeServer(*[FakeResponse(b"012", Content_Length="10") for _ in range(3)])
        c, t = client(server, max_retries=2, default_backoff=10)
        with tempfile.TemporaryDirectory() as tmp, self.assertRaises(polite.TruncatedDownload) as e:
            c.get("https://x/f.nc", dest=f"{tmp}/f")
        self.assertIsInstance(e.exception, polite.RetryLater)
        self.assertIn("3 of 10 bytes", str(e.exception))
        self.assertEqual(len(server.requests), 3)
        self.assertEqual(t.slept, [10.0, 20.0])

    def test_truncated_backoff_overrides_and_paces_every_retry(self):
        server = FakeServer(FakeResponse(b"0", Content_Length="2"), FakeResponse(b"01", Content_Length="2"))
        c, t = client(server, truncated_backoff=0.0, min_interval=5)
        c.get("https://x/f")
        self.assertEqual(t.slept, [0.0, 5.0])  # no backoff, but still one request per min_interval

    def test_may_retry_refusing_gives_up_at_once(self):
        asked = []
        server = FakeServer(FakeResponse(b"0", Content_Length="2"), FakeResponse(b"01", Content_Length="2"))
        c, t = client(server, default_backoff=60, may_retry=lambda wait: asked.append(wait) or False)
        with self.assertRaises(polite.TruncatedDownload):
            c.get("https://x/f")
        self.assertEqual(asked, [180.0])  # the 60 s backoff and one request timeout
        self.assertEqual(len(server.requests), 1)
        self.assertEqual(t.slept, [])

    def test_a_backoff_over_max_wait_gives_up(self):
        c, t = client(FakeServer(FakeResponse(b"0", Content_Length="2")), default_backoff=600, max_wait=300)
        with self.assertRaises(polite.TruncatedDownload):
            c.get("https://x/f")
        self.assertEqual(t.slept, [])

    def test_connection_breaking_mid_body_is_retried(self):
        for error in (http.client.IncompleteRead(b"01", 8), ConnectionResetError(104, "reset"), TimeoutError("timed out")):
            for dest in (False, True):
                with self.subTest(error=type(error).__name__, dest=dest), tempfile.TemporaryDirectory() as tmp:
                    server = FakeServer(BrokenResponse(b"01", error=error, Content_Length="10"), FakeResponse(b"0123456789", Content_Length="10"))
                    c, _ = client(server, default_backoff=1)
                    r = c.get("https://x/f", dest=f"{tmp}/f" if dest else None)
                    self.assertEqual(r.size, 10)
                    self.assertEqual(len(server.requests), 2)

    def test_a_disk_error_is_not_retried(self):
        server = FakeServer(FakeResponse(b"0123456789", Content_Length="10"))
        c, _ = client(server)
        with self.assertRaises(OSError):
            c.get("https://x/f", dest="/nonexistent-dir/f")
        self.assertEqual(len(server.requests), 1)

    def test_no_content_length_is_accepted_as_before(self):
        c, t = client(FakeServer(FakeResponse(b"0123")))
        r = c.get("https://x/f")
        self.assertEqual((r.size, r.body), (4, b"0123"))
        self.assertEqual(t.slept, [])

    def test_a_content_encoding_skips_the_length_check(self):
        c, _ = client(FakeServer(FakeResponse(b"decoded body", Content_Length="5", Content_Encoding="gzip")))
        self.assertEqual(c.get("https://x/f").size, 12)

    def test_a_206_part_is_checked_against_its_own_length(self):
        server = FakeServer(
            FakeResponse(b"23", status=206, Content_Length="4", Content_Range="bytes 2-5/100"),
            FakeResponse(b"2345", status=206, Content_Length="4", Content_Range="bytes 2-5/100"),
        )
        c, _ = client(server, default_backoff=1)
        r = c.get("https://x/f", byte_range=(2, 5))
        self.assertEqual((r.status, r.body), (206, b"2345"))
        self.assertEqual(len(server.requests), 2)

    def test_304_is_unaffected(self):
        server = FakeServer(FakeResponse(b"", status=304, ETag='"abc"', Content_Length="10"))
        c, t = client(server)
        r = c.get("https://x/f", etag='"abc"')
        self.assertTrue(r.not_modified)
        self.assertEqual(len(server.requests), 1)
        self.assertEqual(t.slept, [])

    def test_unreadable_content_length_is_ignored(self):
        self.assertIsNone(polite.expected_length(headers(Content_Length="ten")))
        self.assertEqual(polite.expected_length(headers(Content_Length="10", Content_Encoding="identity")), 10)


def reset():
    """What urlopen raised in production (2026-12-10): the reset wrapped in a URLError."""
    return urllib.error.URLError(ConnectionResetError(104, "Connection reset by peer"))


def bad_certificate():
    return ssl.SSLCertVerificationError(1, "[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: self-signed certificate")


class ConnectFailures(unittest.TestCase):
    """No response at all: the connection was not opened, or went away before the status line."""

    OK = b"0123456789"

    def test_a_failure_to_connect_is_retried_then_succeeds(self):
        transient = (
            reset(),
            ConnectionResetError(104, "Connection reset by peer"),
            urllib.error.URLError(ConnectionRefusedError(111, "Connection refused")),
            urllib.error.URLError(TimeoutError("timed out")),
            TimeoutError("The read operation timed out"),
            socket.timeout("timed out"),
            http.client.RemoteDisconnected("Remote end closed connection without response"),
            urllib.error.URLError(ssl.SSLEOFError(8, "EOF occurred in violation of protocol")),
            ssl.SSLZeroReturnError(6, "TLS/SSL connection has been closed (EOF)"),
            urllib.error.URLError(socket.gaierror(socket.EAI_AGAIN, "Temporary failure in name resolution")),
        )
        for error in transient:
            inner = getattr(error, "reason", error)
            with self.subTest(error=f"{type(error).__name__}({type(inner).__name__})"):
                server = FakeServer(error, FakeResponse(self.OK, Content_Length="10"))
                c, t = client(server)
                with self.assertLogs("ingest", level="WARNING") as logs:
                    r = c.get("https://x/f", etag='"e"', byte_range=(0, 9))
                self.assertEqual((r.body, len(server.requests), c.requests), (self.OK, 2, 2))
                self.assertEqual(t.slept, [30.0])  # the body errors' backoff; the pacing interval is inside it
                self.assertEqual([m.getMessage() for m in logs.records], [f"https://x/f could not be reached (attempt 1 of 4): {type(inner).__name__}: {inner}"])
                self.assertEqual(server.requests[1].get_header("If-none-match"), '"e"')
                self.assertEqual(server.requests[1].get_header("Range"), "bytes=0-9")

    def test_persistent_failures_end_as_retry_later_after_max_retries(self):
        server = FakeServer(*(reset() for _ in range(9)))
        c, t = client(server)
        with self.assertLogs("ingest", level="WARNING") as logs, self.assertRaises(polite.RetryLater) as cm:
            c.get("https://x/f")
        self.assertEqual(len(server.requests), 4)  # the first and max_retries more, never a fifth
        self.assertEqual(t.slept, [30.0, 60.0, 120.0])
        self.assertIs(type(cm.exception), polite.RetryLater)  # the name the backfill state machine retries
        self.assertEqual(str(cm.exception), "https://x/f could still not be reached after 3 retries (ConnectionResetError: [Errno 104] Connection reset by peer)")
        self.assertIsInstance(cm.exception.__cause__, urllib.error.URLError)
        self.assertEqual(len(logs.records), 4)
        self.assertIn("attempt 4 of 4", logs.records[-1].getMessage())

    def test_the_wait_is_bounded_by_the_time_left(self):
        asked = []

        def may_retry(wait):
            asked.append(wait)
            return wait <= 150

        server = FakeServer(reset(), reset(), FakeResponse(self.OK))
        c, t = client(server, may_retry=may_retry)
        with self.assertLogs("ingest", level="WARNING"), self.assertRaises(polite.RetryLater) as cm:
            c.get("https://x/f")
        # Asked for the wait and one request timeout (120 s): the retry may hang that long too. The 60 s wait was never started.
        self.assertEqual((asked, t.slept, len(server.requests)), ([150.0, 180.0], [30.0], 2))
        self.assertIn("no time left in this invocation to wait 60 s and ask again (up to 120 s)", str(cm.exception))

    def test_a_host_that_hangs_on_connect_ends_before_the_time_is_spent(self):
        # 400 s of invocation left, 90 s kept for writing: every request hangs for the whole 120 s timeout.
        t = FakeTime()
        start, total, reserve = t.now, 400.0, 90.0
        requests = []

        def hangs(req, timeout=None):
            requests.append(req)
            t.now += timeout
            raise urllib.error.URLError(TimeoutError("timed out"))

        def may_retry(wait):
            return total - (t.now - start) - wait >= reserve

        c, _ = client(hangs, t, may_retry=may_retry)
        with self.assertLogs("ingest", level="WARNING"), self.assertRaises(polite.RetryLater):
            c.get("https://x/f")
        self.assertEqual((len(requests), t.slept), (2, [30.0]))  # a third request could have ended at 450 s
        self.assertLessEqual(t.now - start, total - reserve)

    def test_a_backoff_over_max_wait_gives_up(self):
        server = FakeServer(reset(), FakeResponse(self.OK))
        c, t = client(server, default_backoff=600, max_wait=300)
        with self.assertLogs("ingest", level="WARNING"), self.assertRaises(polite.RetryLater):
            c.get("https://x/f")
        self.assertEqual((t.slept, len(server.requests)), ([], 1))

    def test_it_backs_off_like_a_body_that_ended_early_and_stays_paced(self):
        server = FakeServer(reset(), reset(), FakeResponse(self.OK))
        c, t = client(server, truncated_backoff=0.0, default_backoff=30.0)
        with self.assertLogs("ingest", level="WARNING"):
            c.get("https://x/f")
        self.assertEqual(t.slept, [0.0, 1.0, 0.0, 1.0])  # no backoff configured: still one request a second

    def test_the_retries_are_one_budget_with_429s_and_short_bodies(self):
        server = FakeServer(reset(), 503, FakeResponse(b"0", Content_Length="2"), reset(), FakeResponse(self.OK))
        c, _ = client(server, default_backoff=1)
        with self.assertLogs("ingest", level="WARNING"), self.assertRaises(polite.RetryLater):
            c.get("https://x/f")
        self.assertEqual(len(server.requests), 4)

    def test_a_403_after_a_reset_still_stops_at_once(self):
        server = FakeServer(reset(), 403, FakeResponse(self.OK))
        c, t = client(server)
        with self.assertLogs("ingest", level="WARNING"), self.assertRaises(polite.StopRun):
            c.get("https://x/f")
        self.assertEqual((len(server.requests), t.slept), (2, [30.0]))

    def test_a_certificate_error_is_never_retried(self):
        for error in (urllib.error.URLError(bad_certificate()), bad_certificate()):
            with self.subTest(error=type(error).__name__):
                server = FakeServer(error, FakeResponse(self.OK))
                c, t = client(server)
                with self.assertNoLogs("ingest", level="WARNING"), self.assertRaises(type(error)) as cm:
                    c.get("https://x/f")
                self.assertIs(cm.exception, error)  # as urlopen raised it, not a RetryLater
                self.assertEqual((len(server.requests), t.slept), (1, []))

    def test_what_a_retry_cannot_fix_is_raised_as_before(self):
        lasting = (
            urllib.error.URLError(ssl.SSLError(1, "[SSL: TLSV1_ALERT_PROTOCOL_VERSION] tlsv1 alert protocol version")),
            urllib.error.URLError(socket.gaierror(socket.EAI_NONAME, "Name or service not known")),
            urllib.error.URLError("unknown url type: ftp"),
            urllib.error.URLError(OSError(101, "Network is unreachable")),
            OSError(28, "No space left on device"),
        )
        for error in lasting:
            with self.subTest(error=str(error)):
                server = FakeServer(error, FakeResponse(self.OK))
                c, t = client(server)
                with self.assertRaises(type(error)) as cm:
                    c.get("https://x/f")
                self.assertIs(cm.exception, error)
                self.assertNotIsInstance(cm.exception, polite.RetryLater)
                self.assertEqual((len(server.requests), t.slept), (1, []))

    def test_an_http_error_is_never_a_connect_failure(self):
        self.assertIsNone(polite.connect_failure(urllib.error.HTTPError("https://x/f", 500, "x", headers(), io.BytesIO(b""))))
        self.assertEqual(polite.connect_failure(reset()), "ConnectionResetError: [Errno 104] Connection reset by peer")


class PacingAcrossRetries(unittest.TestCase):
    """The 1 request/second rule holds across retries, and refusals beat retries."""

    def test_a_retry_after_of_zero_or_in_the_past_still_waits_the_interval(self):
        for retry_after in ("0", "Tue, 14 Nov 2023 22:00:00 GMT"):  # the wall clock is 22:13:20
            server = FakeServer((503, {"Retry-After": retry_after}), FakeResponse(b"ok"))
            c, t = client(server)
            self.assertEqual(c.get("https://x/f").body, b"ok")
            # The asked-for wait is 0, then the pacing sleeps the full interval before the retry.
            self.assertEqual(t.slept, [0.0, 1.0], retry_after)
            self.assertEqual(c.requests, 2)

    def test_the_interval_is_measured_from_the_last_attempt_not_the_first(self):
        server = FakeServer((429, {"Retry-After": "3"}), FakeResponse(b"a"), FakeResponse(b"b"))
        c, t = client(server, min_interval=5)
        c.get("https://x/1")
        c.get("https://x/2")
        # 3 s asked, 2 s more to make up the 5 s interval since the first attempt, then 5 s after the retry.
        self.assertEqual(t.slept, [3.0, 2.0, 5.0])

    def test_validators_and_range_are_sent_again_on_every_retry(self):
        server = FakeServer((503, {"Retry-After": "1"}), FakeResponse(b"x", status=206))
        c, _ = client(server)
        c.get("https://x/f", etag='"e"', last_modified="Tue, 26 May 2026 00:00:00 GMT", byte_range=(10, 19))
        for req in server.requests:
            self.assertEqual(req.get_header("If-none-match"), '"e"')
            self.assertEqual(req.get_header("If-modified-since"), "Tue, 26 May 2026 00:00:00 GMT")
            self.assertEqual(req.get_header("Range"), "bytes=10-19")

    def test_a_403_after_a_503_stops_at_once(self):
        server = FakeServer((503, {"Retry-After": "2"}), 403, FakeResponse(b"never reached"))
        c, t = client(server, max_retries=5)
        with self.assertRaises(polite.StopRun):
            c.get("https://x/f")
        self.assertEqual(len(server.requests), 2)
        self.assertEqual(t.slept, [2.0])  # no backoff after the 403

    def test_a_404_is_an_http_error_and_not_retried(self):
        server = FakeServer(404, FakeResponse(b"never reached"))
        c, t = client(server)
        with self.assertRaises(polite.HttpError) as e:
            c.get("https://x/f")
        self.assertEqual((e.exception.status, len(server.requests), t.slept), (404, 1, []))

    def test_a_bad_byte_range_is_refused_before_any_request(self):
        server = FakeServer(FakeResponse(b"never reached"))
        c, _ = client(server)
        for bad in [(5, 4), (-1, 3)]:
            with self.assertRaises(ValueError, msg=bad):
                c.get("https://x/f", byte_range=bad)
        self.assertEqual((server.requests, c.requests), ([], 0))

    def test_retry_after_parsing(self):
        now = lambda: 1_700_000_000.0  # noqa: E731
        self.assertEqual(polite.retry_after_seconds(" 120 ", now), 120.0)
        self.assertIsNone(polite.retry_after_seconds(None, now))
        # Not delta-seconds (a decimal, a negative) and not a date: unreadable, so the default backoff applies.
        for bad in ("1.5", "-5", "soon", ""):
            self.assertIsNone(polite.retry_after_seconds(bad, now), bad)


class Left:
    """A Lambda context on the fake clock: `total` seconds from when it was made."""

    def __init__(self, t: FakeTime, total: float):
        self.t, self.ends = t, t.now + total

    def left(self) -> float:
        return self.ends - self.t.now

    def get_remaining_time_in_millis(self) -> int:
        return int(self.left() * 1000)


class _Sock:
    """What polite._socket_of finds under an http.client response: its timeout can be set."""

    def __init__(self):
        self.timeout = None
        self.set = []

    def settimeout(self, s):
        self.timeout = s
        self.set.append(s)

    def fileno(self):
        return 3  # open


class _Fp:
    def __init__(self, sock):
        self.raw = type("Raw", (), {"_sock": sock})()


class SlowBody(FakeResponse):
    """A body arriving `step` bytes every `every` seconds of the fake clock,
    as a socket would hand it over: `read1` returns one piece, and a piece
    that takes longer than the socket's timeout raises TimeoutError once
    that timeout has passed. `read(n)` behaves as http.client's does on such
    a body: it comes back only once n bytes (or the whole body) have arrived."""

    def __init__(self, t: FakeTime, body: bytes, step: int, every: float, **hdrs):
        super().__init__(body, Content_Length=str(len(body)), **hdrs)
        self.t, self.step, self.every = t, step, every
        self.sock = _Sock()
        self.fp = _Fp(self.sock)

    def read1(self, n=-1):
        if self.tell() >= len(self.getvalue()):
            return b""
        limit = self.sock.timeout
        if limit is not None and self.every > limit:
            self.t.now += limit
            raise TimeoutError("timed out")
        self.t.now += self.every
        return io.BytesIO.read(self, self.step if n < 0 else min(n, self.step))

    def read(self, n=-1):
        out = b""
        while (n < 0 or len(out) < n) and (piece := self.read1(-1 if n < 0 else n - len(out))):
            out += piece
        return out


class AttemptDeadlines(unittest.TestCase):
    """A body that trickles in (each read under the 120 s socket timeout) ends
    at the attempt's deadline, as a body that ended early; a healthy large
    body that takes longer than one timeout is not cut."""

    def run_get(self, total, reserve, body, step, every, dest=True, **kw):
        t = FakeTime()
        ctx = Left(t, total)
        res = SlowBody(t, body, step, every)
        server = FakeServer(res)
        c, _ = client(server, t, budget=polite.Budget(ctx, reserve), **kw)
        return c, t, ctx, res, server

    def test_a_drip_ends_at_the_deadline_with_the_jobs_time_left(self):
        # IMERG's numbers: 180 s held back, 400 s left. The reserve holds 60 s besides one request,
        # so the body may arrive until 60 s are left: 340 s. Ten bytes every 100 s would take 28 hours.
        for dest in (True, False):
            with self.subTest(dest=dest), tempfile.TemporaryDirectory() as tmp:
                c, t, ctx, res, server = self.run_get(400.0, 180.0, b"x" * 10_000, 10, 100.0)
                with self.assertRaises(polite.TruncatedDownload) as e:
                    c.get("https://x/f.nc", dest=f"{tmp}/f" if dest else None)
                self.assertEqual(ctx.left(), 60.0)  # ended on the deadline: the read in flight was cut to the 40 s left to it
                self.assertEqual(res.sock.set, [120.0, 120.0, 120.0, 40.0])
                self.assertEqual((len(server.requests), t.slept), (1, []))  # no retry: it would not fit
                self.assertIn("after 0 retries", str(e.exception))
                self.assertEqual(sorted(Path(tmp).iterdir()), [])

    def test_a_drip_whose_read_ends_past_the_deadline_is_cut_before_the_next_read(self):
        # The same without a socket to set a timeout on (not http.client's response): the deadline is still looked at before every read.
        t = FakeTime()
        ctx = Left(t, 400.0)
        res = SlowBody(t, b"x" * 10_000, 10, 100.0)
        del res.fp
        c, _ = client(FakeServer(res), t, budget=polite.Budget(ctx, 180.0))
        with self.assertRaises(polite.TruncatedDownload) as e:
            c.get("https://x/f.nc")
        self.assertIn("still arriving at the attempt's deadline", str(e.exception))
        self.assertEqual(ctx.left(), 0.0)  # four reads of 100 s: one read late, which is why the socket's timeout is cut (the test above)

    def test_a_request_started_at_the_floor_has_one_timeout(self):
        # 150 s left, the least a request starts with: one timeout for the body, MIN_FINISH_S left after it.
        c, t, ctx, res, server = self.run_get(150.0, 180.0, b"x" * 10_000, 10, 50.0)
        with self.assertRaises(polite.TruncatedDownload):
            c.get("https://x/f.nc")
        self.assertEqual(ctx.left(), polite.MIN_FINISH_S)
        self.assertEqual(len(server.requests), 1)

    def test_a_healthy_large_body_that_takes_longer_than_one_timeout_is_not_cut(self):
        # CHIRPS's numbers: 360 s held back, a file arriving steadily for 320 s (nearly three timeouts) from 900 s left.
        body = bytes(range(256)) * 256
        with tempfile.TemporaryDirectory() as tmp:
            c, t, ctx, res, server = self.run_get(900.0, 360.0, body, 1024, 5.0)
            r = c.get("https://x/f.nc", dest=f"{tmp}/f.nc")
            self.assertEqual((r.size, ctx.left()), (len(body), 580.0))
            self.assertEqual(Path(f"{tmp}/f.nc").read_bytes(), body)
            self.assertEqual([p.name for p in Path(tmp).iterdir()], ["f.nc"])

    def test_a_slow_file_started_at_the_reserve_keeps_what_the_reserve_holds_for_after_it(self):
        # From exactly CHIRPS's 360 s: the body has one timeout, and 240 s stay for decoding and the writes.
        c, t, ctx, res, server = self.run_get(360.0, 360.0, b"x" * 100_000, 1000, 5.0)
        with self.assertRaises(polite.TruncatedDownload):
            c.get("https://x/f.nc")
        self.assertEqual(ctx.left(), 240.0)

    def test_a_body_cut_at_its_deadline_is_not_asked_for_again(self):
        # 700 s left on a reserve of 580: the body has until 460 s are left (240 s). A retry needs the reserve
        # after its wait and one more timeout, and a deadline always ends inside the reserve: none is made.
        c, t, ctx, res, server = self.run_get(700.0, 580.0, b"x" * 10_000, 10, 100.0)
        with self.assertRaises(polite.TruncatedDownload):
            c.get("https://x/f.nc")
        self.assertEqual((len(server.requests), t.slept), (1, []))
        self.assertEqual(ctx.left(), 460.0)  # the reserve less one timeout

    def test_without_a_budget_there_is_no_deadline(self):
        t = FakeTime()
        res = SlowBody(t, b"x" * 50, 10, 100.0)
        c, _ = client(FakeServer(res), t)
        self.assertEqual(c.get("https://x/f").size, 50)
        self.assertEqual(res.sock.set, [])  # a command line run: the socket keeps its timeout

    def test_a_real_socket_is_cut_at_the_deadline(self):
        # http.client's own response over loopback, opened with urllib's plain handlers: proves polite._socket_of
        # still finds the socket on this Python, and that read_chunks cuts that socket's timeout to the time left,
        # so the read in flight ends with the deadline. About three seconds of real time, and none of it measured:
        # the test asserts what happened (the timeouts the client's socket was given, how the attempt ended, the
        # client hanging up on a server that was still holding the body), which a loaded machine doesn't change.
        # It used to assert the whole thing took under 2.5 s, which a busy runner missed.
        import http.server
        import threading
        import time

        TIMEOUT, DEADLINE = 2.0, 3.0
        stop, hung_up = threading.Event(), threading.Event()

        class DripThenSilence(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Length", "1000")
                self.end_headers()
                try:
                    for _ in range(50):  # 2.5 s: past one timeout from the start, short of the deadline
                        self.wfile.write(b"x")
                        self.wfile.flush()
                        if stop.wait(0.05):
                            return
                    # Then nothing, with 950 bytes owed and the connection held open: only the client can end this.
                    self.connection.settimeout(30)
                    if self.connection.recv(1) == b"" and not stop.is_set():
                        hung_up.set()
                except OSError:
                    pass  # the client hung up mid-drip: hung_up stays unset and the test says so

            def log_message(self, *a):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), DripThenSilence)
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(stop.set)
        url = f"http://127.0.0.1:{server.server_address[1]}/f"
        direct = urllib.request.build_opener(urllib.request.ProxyHandler({})).open  # never through a proxy from the environment

        # Every timeout this thread (the client) gives a socket; the server's threads are not recorded.
        me, given, settimeout = threading.get_ident(), [], socket.socket.settimeout

        def spy(sock, value):
            if threading.get_ident() == me:
                given.append(value)
            return settimeout(sock, value)

        # A 2 s timeout and a second over its floor left: the body's deadline is 3 s from the start.
        ctx = _Ends(DEADLINE + polite.MIN_FINISH_S)
        c = polite.PoliteClient(min_interval=0.0, max_retries=0, timeout=TIMEOUT, budget=polite.Budget(ctx, TIMEOUT + polite.MIN_FINISH_S), opener=direct)
        with unittest.mock.patch.object(socket.socket, "settimeout", spy), self.assertRaises(polite.TruncatedDownload) as caught:
            c.get(url)
        # How it ended: the read in flight timed out on the socket (the server was silent), or, had the drip
        # been slowed past the deadline, the look before a read found no time left. Either is the deadline's.
        self.assertRegex(str(caught.exception), r"ended early \((TimeoutError mid-body|the body was still arriving at the attempt's deadline)\) after 0 retries")
        # What the socket was given: the whole timeout while the deadline was further off than that, then the
        # time left, falling with each read. The last one, the read that was in flight at the end, is the
        # smallest and under the timeout: the 2 s the socket came with would have run past the deadline.
        self.assertEqual(given[0], TIMEOUT)  # the connection's own
        self.assertTrue(all(0 < v <= TIMEOUT for v in given), given)
        cut = [v for v in given if v < TIMEOUT]
        self.assertGreater(len(cut), 0, given)
        self.assertEqual(given, [TIMEOUT] * (len(given) - len(cut)) + sorted(cut, reverse=True))  # once cut, only ever less time left
        self.assertEqual(given[-1], min(given))
        self.assertLessEqual(given[-1], DEADLINE - TIMEOUT)  # set after the first second: no more than what the deadline left
        # And the client let go of the connection while the server still held the body open.
        self.assertTrue(hung_up.wait(10), "the server was not hung up on while it held the body")

    def test_the_control_without_the_cut_the_sockets_own_timeout_runs_past_the_deadline(self):
        # The same reads with no deadline given to read_chunks: the socket keeps the timeout it came with
        # (nothing sets another), which is what the assertions above would see if the cut were removed.
        base = loopback(self, _Bodies)
        direct = urllib.request.build_opener(urllib.request.ProxyHandler({})).open
        import threading

        me, given, settimeout = threading.get_ident(), [], socket.socket.settimeout

        def spy(sock, value):
            if threading.get_ident() == me:
                given.append(value)
            return settimeout(sock, value)

        with unittest.mock.patch.object(socket.socket, "settimeout", spy), direct(base + "/big", timeout=2.0) as res:
            self.assertEqual(b"".join(polite.read_chunks(res, None, lambda: 0.0, 2.0)), BIG)
        self.assertEqual(given, [2.0])


class NoPartialFile(unittest.TestCase):
    """`dest` is the whole file or nothing: a failed or abandoned download
    leaves neither a file at `dest` nor its part beside it, and never touches
    a file that was there."""

    def failures(self, t):
        yield "always short", polite.TruncatedDownload, [FakeResponse(b"012", Content_Length="10") for _ in range(3)], {}
        yield "broken mid-body", polite.TruncatedDownload, [BrokenResponse(b"0123", ConnectionResetError(104, "reset"), Content_Length="10") for _ in range(3)], {}
        yield "short, then a 403", polite.StopRun, [FakeResponse(b"012", Content_Length="10"), 403], {}
        yield "short, then a 404", polite.HttpError, [FakeResponse(b"012", Content_Length="10"), 404], {}
        yield "short, then 503s", polite.RetryLater, [FakeResponse(b"012", Content_Length="10"), 503, 503], {}
        yield "short, then no connection", polite.RetryLater, [FakeResponse(b"012", Content_Length="10"), reset(), reset()], {}
        yield "short, then a bad certificate", ssl.SSLCertVerificationError, [FakeResponse(b"012", Content_Length="10"), bad_certificate()], {}
        yield "short, no time to retry", polite.TruncatedDownload, [FakeResponse(b"012", Content_Length="10")], {"may_retry": lambda wait: False}
        yield "an error that is not retried (a full disk)", OSError, [BrokenResponse(b"0123", OSError(28, "No space left on device"), Content_Length="10")], {}
        yield "interrupted", KeyboardInterrupt, [BrokenResponse(b"0123", KeyboardInterrupt(), Content_Length="10")], {}
        yield "a drip past its deadline", polite.TruncatedDownload, [SlowBody(t, b"x" * 1000, 10, 100.0)], {"budget": polite.Budget(Left(t, 400.0), 180.0)}

    def test_no_failure_leaves_a_file(self):
        import logging

        logging.disable(logging.WARNING)
        self.addCleanup(logging.disable, logging.NOTSET)
        kinds = 0
        for existing in (None, b"the file that was there"):
            for name, error, script, kw in self.failures(FakeTime()):
                t = next(s.t for s in script if isinstance(s, SlowBody)) if name.startswith("a drip") else FakeTime()
                with self.subTest(kind=name, existing=existing is not None), tempfile.TemporaryDirectory() as tmp:
                    dest = Path(tmp) / "f.nc"
                    if existing is not None:
                        dest.write_bytes(existing)
                    c, _ = client(FakeServer(*script), t, max_retries=2, default_backoff=10, **kw)
                    with self.assertRaises(error):
                        c.get("https://x/f.nc", dest=str(dest))
                    self.assertEqual([p.name for p in Path(tmp).iterdir()], [] if existing is None else ["f.nc"])
                    if existing is not None:
                        self.assertEqual(dest.read_bytes(), existing)
                    kinds += 1
        self.assertEqual(kinds, 22)

    def test_a_download_is_renamed_into_place_only_when_whole(self):
        seen = []

        class Watched(FakeResponse):
            def read1(self, n=-1):
                seen.append(sorted(p.name for p in Path(self.tmp).iterdir()))
                return super().read1(n)

        with tempfile.TemporaryDirectory() as tmp:
            res = Watched(b"0123456789", Content_Length="10")
            res.tmp = tmp
            c, _ = client(FakeServer(res))
            r = c.get("https://x/f.nc", dest=f"{tmp}/f.nc")
            self.assertEqual(r.size, 10)
            self.assertEqual(set(map(tuple, seen)), {("f.nc.part",)})  # while the body arrives there is only the part
            self.assertEqual([p.name for p in Path(tmp).iterdir()], ["f.nc"])
            self.assertEqual(Path(f"{tmp}/f.nc").read_bytes(), b"0123456789")

    def test_a_304_leaves_the_file_that_was_there(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "f.nc"
            dest.write_bytes(b"held")
            c, _ = client(FakeServer(304))
            self.assertTrue(c.get("https://x/f.nc", etag='"a"', dest=str(dest)).not_modified)
            self.assertEqual((dest.read_bytes(), [p.name for p in Path(tmp).iterdir()]), (b"held", ["f.nc"]))

    def test_a_part_left_by_a_killed_run_is_overwritten(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(f"{tmp}/f.nc.part").write_bytes(b"stale bytes from a run that was killed, longer than the file")
            c, _ = client(FakeServer(FakeResponse(b"0123456789", Content_Length="10")))
            c.get("https://x/f.nc", dest=f"{tmp}/f.nc")
            self.assertEqual(Path(f"{tmp}/f.nc").read_bytes(), b"0123456789")
            self.assertEqual([p.name for p in Path(tmp).iterdir()], ["f.nc"])


BIG = bytes(range(256)) * 12_000  # 3 MiB: many socket reads, and more than one of read_chunks' 1 MiB


class _Bodies(__import__("http.server").server.BaseHTTPRequestHandler):
    """A loopback origin: whole bodies that *complete*, each way a server can frame one."""

    protocol_version = "HTTP/1.1"
    BODIES = {"/small": b"hello", "/big": BIG, "/empty": b""}

    def do_GET(self):
        if self.path == "/304":
            self.send_response(304)
            self.send_header("ETag", '"a"')
            self.end_headers()
        elif self.path == "/chunked":
            self.send_response(200)
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            for i in range(0, len(BIG), 700_000):
                piece = BIG[i : i + 700_000]
                self.wfile.write(b"%x\r\n" % len(piece) + piece + b"\r\n")
            self.wfile.write(b"0\r\n\r\n")
        elif self.path == "/keepalive":  # the server leaves the connection open after a whole body
            self.send_response(200)
            self.send_header("Content-Length", "5")
            self.send_header("Connection", "keep-alive")
            self.end_headers()
            self.wfile.write(b"hello")
            self.close_connection = False
        else:
            body = self.BODIES[self.path]
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("ETag", '"b"')
            self.end_headers()
            self.wfile.write(body)

    def log_message(self, *a):
        pass


def loopback(test: unittest.TestCase, handler) -> str:
    """A stdlib HTTP server on 127.0.0.1, an ephemeral port, in this process, until the test ends."""
    import http.server
    import threading

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    test.addCleanup(server.server_close)
    test.addCleanup(server.shutdown)
    return f"http://127.0.0.1:{server.server_address[1]}"


#: The client's own opener (polite.urlopen: urllib's, with the attempt's deadline over the headers too), but never
#: through a proxy named in the environment. PLAIN is urllib's without the deadline's reader, to compare against.
DIRECT = polite.bounded_opener(urllib.request.ProxyHandler({}))
PLAIN = urllib.request.build_opener(urllib.request.ProxyHandler({})).open


class _Lambda:
    """A context with the Lambda's whole 900 s left."""

    def get_remaining_time_in_millis(self) -> int:
        return 900_000


class RealSocketsThatComplete(unittest.TestCase):
    """THE GUARD FOR polite.read_chunks: whole bodies over a real socket,
    through http.client's own response, with a budget (so with a deadline).

    The in-memory fakes above can't stand in for this: when http.client hands
    over a body's last bytes it closes `res.fp`, and the socket closes with it
    (urllib has already dropped its own reference). A read loop that touches
    the socket after that (2026-12-25: `settimeout` before the read that would
    have returned b"") dies with `OSError: [Errno 9] Bad file descriptor` on
    every download that completes, which no fake showed and the one loopback
    test then (a body that never completes) could not. Any change to the read
    loop is exercised here against each framing; keep these tests real."""

    def setUp(self):
        self.base = loopback(self, _Bodies)

    def client(self):
        return polite.PoliteClient(contact="ops@example.com", min_interval=0.0, budget=polite.Budget(_Lambda(), 200.0), opener=DIRECT)

    def test_every_framing_in_memory(self):
        for path, body in (("/small", b"hello"), ("/big", BIG), ("/chunked", BIG), ("/empty", b""), ("/keepalive", b"hello")):
            with self.subTest(path=path):
                r = self.client().get(self.base + path)
                self.assertEqual((r.status, r.size), (200, len(body)))
                self.assertEqual(r.body, body)

    def test_every_framing_to_a_file(self):
        for path, body in (("/small", b"hello"), ("/big", BIG), ("/chunked", BIG), ("/empty", b""), ("/keepalive", b"hello")):
            with self.subTest(path=path), tempfile.TemporaryDirectory() as tmp:
                dest = Path(tmp) / "f.nc"
                r = self.client().get(self.base + path, dest=str(dest))
                self.assertEqual((r.status, r.size, r.body), (200, len(body), None))
                self.assertEqual(dest.read_bytes(), body)  # the rename, on a real filesystem, of a real completed body
                self.assertEqual([p.name for p in Path(tmp).iterdir()], ["f.nc"])  # no .part left

    def test_a_304(self):
        r = self.client().get(self.base + "/304", etag='"a"')
        self.assertTrue(r.not_modified)
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "f.nc"
            dest.write_bytes(b"held")
            self.assertTrue(self.client().get(self.base + "/304", etag='"a"', dest=str(dest)).not_modified)
            self.assertEqual((dest.read_bytes(), [p.name for p in Path(tmp).iterdir()]), (b"held", ["f.nc"]))

    def test_one_client_many_requests(self):
        c = self.client()
        for _ in range(3):
            self.assertEqual(c.get(self.base + "/small").body, b"hello")
        self.assertEqual(c.get(self.base + "/big").size, len(BIG))

    def test_a_command_line_run_without_a_budget(self):
        c = polite.PoliteClient(min_interval=0.0, opener=DIRECT)
        self.assertEqual(c.get(self.base + "/big").body, BIG)
        self.assertEqual(c.get(self.base + "/chunked").body, BIG)

    def test_read_chunks_never_touches_a_closed_socket(self):
        # The loop itself, on http.client's response: the socket is looked up before each read and left alone once closed.
        import time

        for path, body in (("/small", b"hello"), ("/chunked", BIG), ("/empty", b"")):
            with self.subTest(path=path), DIRECT(self.base + path, timeout=5) as res:
                self.assertEqual(b"".join(polite.read_chunks(res, time.monotonic() + 30, time.monotonic, 5.0)), body)
                self.assertIsNone(polite._socket_of(res))  # http.client closed it with the last bytes


def trickling_origin(test: unittest.TestCase, head: bytes, every: float, prompt: bytes = b"", after: bytes = b"", hold: float = 0.0, tls: ssl.SSLContext | None = None) -> str:
    """A loopback origin on a bare socket (http.server writes its headers in one piece): it reads the request,
    waits `hold`, sends `prompt` at once, then `head` one byte every `every` seconds, then `after` at once, and closes.
    It stops when the client hangs up or the test ends."""
    import threading

    stop = threading.Event()
    listener = socket.create_server(("127.0.0.1", 0))
    listener.settimeout(0.1)

    def serve(raw):
        with contextlib.ExitStack() as closing:
            closing.enter_context(raw)
            try:
                raw.settimeout(5)
                conn = raw if tls is None else closing.enter_context(tls.wrap_socket(raw, server_side=True))
                while b"\r\n\r\n" not in conn.recv(65536):
                    pass
                if stop.wait(hold):
                    return
                conn.sendall(prompt)
                for i in range(len(head)):
                    conn.sendall(head[i : i + 1])
                    if stop.wait(every):
                        return
                conn.sendall(after)
            except OSError:
                pass  # the client hung up at its deadline, which is what the test is waiting for

    def accept():
        while not stop.is_set():
            try:
                conn, _ = listener.accept()
            except TimeoutError:
                continue
            except OSError:
                return
            threading.Thread(target=serve, args=(conn,), daemon=True).start()

    thread = threading.Thread(target=accept, daemon=True)
    thread.start()
    test.addCleanup(listener.close)
    test.addCleanup(thread.join, 2)
    test.addCleanup(stop.set)
    return f"{'http' if tls is None else 'https'}://127.0.0.1:{listener.getsockname()[1]}/f"


class _Ends:
    """A Lambda context on the real clock, `left` seconds from now."""

    def __init__(self, left: float):
        import time

        self.clock, self.ends = time.monotonic, time.monotonic() + left

    def get_remaining_time_in_millis(self) -> int:
        return int((self.ends - self.clock()) * 1000)


class HeadersUnderTheDeadline(unittest.TestCase):
    """A server that accepts the connection and then trickles its status line
    or its headers, every byte inside the socket's timeout, is cut at the
    attempt's deadline like a body is; before, only the Lambda's own timeout
    ended it. Real sockets throughout (the path is http.client's own reading
    of a socket; a fake has none), a second or two of real time each."""

    SLOW_HEAD = b"X-Slow: " + b"a" * 60 + b"\r\n"  # 70 bytes at five a second: fourteen seconds
    #: The wall-time bound of a cut attempt. Not a measure of speed: the cause is asserted from the error (the
    #: deadline's own message), and this only tells "cut" from "the server was waited out", which takes its
    #: whole fourteen seconds. The cut comes at 1.5 s, so a runner would have to stall for over eight seconds
    #: to fail it, and the lower bound (1.2 s) can't be missed by a slow one at all.
    CUT_WITHIN_S = 10.0

    def cut(self, url, opener=DIRECT):
        """One attempt, a 1 s timeout, a deadline 1.5 s from its start: (the error, the seconds it took)."""
        import time

        c = polite.PoliteClient(min_interval=0.0, max_retries=0, timeout=1.0, budget=polite.Budget(_Ends(1.5 + polite.MIN_FINISH_S), 1.0 + polite.MIN_FINISH_S), opener=opener)
        began = time.monotonic()
        with self.assertRaises(polite.RetryLater) as caught, self.assertLogs("ingest", "WARNING"):
            c.get(url)
        return caught.exception, time.monotonic() - began

    def test_trickled_headers_end_at_the_deadline(self):
        e, took = self.cut(trickling_origin(self, self.SLOW_HEAD, 0.2, prompt=b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n"))
        self.assertNotIsInstance(e, polite.TruncatedDownload)  # no response was had: a connection that timed out, not a short body
        self.assertRegex(str(e), "could still not be reached after 0 retries .*TimeoutError: the response was still arriving at the attempt's deadline")
        self.assertGreaterEqual(took, 1.2)
        self.assertLess(took, self.CUT_WITHIN_S)

    def test_a_trickled_status_line_ends_at_the_deadline(self):
        e, took = self.cut(trickling_origin(self, b"HTTP/1.1 200 " + b"O" * 60 + b"\r\n", 0.2))
        self.assertRegex(str(e), "TimeoutError: the response was still arriving at the attempt's deadline")
        self.assertGreaterEqual(took, 1.2)
        self.assertLess(took, self.CUT_WITHIN_S)

    def test_a_dest_is_not_created_and_no_part_is_left(self):
        with tempfile.TemporaryDirectory() as tmp:
            import time

            c = polite.PoliteClient(min_interval=0.0, max_retries=0, timeout=1.0, budget=polite.Budget(_Ends(1.5 + polite.MIN_FINISH_S), 1.0 + polite.MIN_FINISH_S), opener=DIRECT)
            began = time.monotonic()
            with self.assertRaisesRegex(polite.RetryLater, "still arriving at the attempt's deadline"), self.assertLogs("ingest", "WARNING"):
                c.get(trickling_origin(self, self.SLOW_HEAD, 0.2, prompt=b"HTTP/1.1 200 OK\r\n"), dest=str(Path(tmp) / "f.nc"))
            self.assertLess(time.monotonic() - began, self.CUT_WITHIN_S)
            self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_a_healthy_slow_start_is_not_cut(self):
        # Headers that take 2.4 s to arrive, five pieces a second: longer than the 2 s timeout before the body, and
        # whole, because the invocation has the time (a deadline far off). The only thing that could fail this on
        # a slow runner is one gap between pieces reaching the socket's 2 s, ten times the gap the origin leaves.
        head = b"X-A: " + b"a" * 5 + b"\r\n"  # 12 bytes
        url = trickling_origin(self, head, 0.2, prompt=b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n", after=b"\r\nhello")
        c = polite.PoliteClient(min_interval=0.0, max_retries=0, timeout=2.0, budget=polite.Budget(_Ends(900.0), 2.0 + polite.MIN_FINISH_S), opener=DIRECT)
        import time

        began = time.monotonic()
        r = c.get(url)
        self.assertEqual((r.status, r.body), (200, b"hello"))
        self.assertGreater(time.monotonic() - began, 2.0)  # the control: it did take longer than one timeout (twelve waits of a fifth of a second can't take less)

    def test_a_silent_server_still_ends_at_the_sockets_timeout(self):
        # Nothing at all for longer than the timeout: the per-read timeout as before, well inside a far deadline.
        # The cause is in the error: the socket's own "timed out", not the deadline's message, and not the origin
        # hanging up (it holds for 30 s and would be a RemoteDisconnected). No bound on the time it took.
        url = trickling_origin(self, b"", 0.1, hold=30.0)
        c = polite.PoliteClient(min_interval=0.0, max_retries=0, timeout=0.5, budget=polite.Budget(_Ends(900.0), 0.5 + polite.MIN_FINISH_S), opener=DIRECT)
        with self.assertRaisesRegex(polite.RetryLater, "TimeoutError: timed out"), self.assertLogs("ingest", "WARNING"):
            c.get(url)

    def test_the_responses_are_read_through_the_deadlines_reader_only_inside_an_attempt(self):
        import time

        base = loopback(self, _Bodies)
        with polite.within(time.monotonic() + 30, time.monotonic), DIRECT(base + "/big", timeout=5) as res:
            self.assertIsInstance(res.fp.raw, polite._DeadlineReader)
            self.assertIsInstance(polite._socket_of(res), socket.socket)
            self.assertEqual(res.read(), BIG)
            self.assertIsNone(polite._socket_of(res))  # closed by http.client with the last bytes, and not touched since
        for opener, attempt in ((DIRECT, None), (PLAIN, time.monotonic() + 30)):  # no deadline, and urllib's own handlers: as it was
            with polite.within(attempt, time.monotonic), opener(base + "/small", timeout=5) as res:
                self.assertNotIsInstance(res.fp.raw, polite._DeadlineReader)
                self.assertEqual(res.read(), b"hello")
        self.assertIsNone(polite._ATTEMPT.get())  # reset on the way out

    def test_a_deadline_already_past_opens_no_connection(self):
        base = loopback(self, _Bodies)
        t = FakeTime()
        with polite.within(t.now - 1, t.clock), self.assertRaises(urllib.error.URLError) as caught:
            DIRECT(base + "/small", timeout=5)
        self.assertIsInstance(caught.exception.reason, TimeoutError)
        self.assertRegex(polite.connect_failure(caught.exception), "deadline passed before the connection was opened")  # weighed like any failure to connect

    def test_the_default_opener_is_the_bounded_one(self):
        import time

        base = loopback(self, _Bodies)
        self.assertIs(polite.PoliteClient().opener, polite.urlopen)
        req = urllib.request.Request(base + "/small")
        with unittest.mock.patch.dict("os.environ", {"no_proxy": "*"}), polite.within(time.monotonic() + 30, time.monotonic), polite.urlopen(req, timeout=5) as res:
            self.assertIsInstance(res.fp.raw, polite._DeadlineReader)
            self.assertEqual(res.read(), b"hello")


class RedirectsUnderTheDeadline(unittest.TestCase):
    """A redirect is one attempt: the connection urllib opens for the second
    hop gets the time the attempt has left, not a fresh `timeout`
    (polite._cut_to_attempt). On a fake clock that moves by the first hop's
    time when the client handles its redirect, so the time left at the second
    is exact; the timeouts are read off the connections as they are opened.
    The clock is moved on the client's own thread, once the 302 has been read:
    moved by the origin's thread before it sent the 302, the client could look
    at the clock before its first read and take the answer as still arriving
    at the deadline (seen under load, 2026-12-26). Loopback only."""

    TIMEOUT = 20.0

    def origin(self, t, takes: float):
        """A loopback origin whose /hop answers 302 to /small, an answer that took `takes` seconds of the fake
        clock by the time the client has it: (its base URL, the paths it was asked for)."""
        asked = []
        handler = urllib.request.HTTPRedirectHandler
        follow = handler.redirect_request

        def after_the_first_hop(h, req, fp, code, msg, headers, newurl):
            fp.read()  # the 302 is all here (it has no body) before any time is counted against it
            t.now += takes
            return follow(h, req, fp, code, msg, headers, newurl)

        patched = unittest.mock.patch.object(handler, "redirect_request", after_the_first_hop)
        patched.start()
        self.addCleanup(patched.stop)

        class Hops(_Bodies):
            def do_GET(self):
                asked.append(self.path)
                if self.path != "/hop":
                    super().do_GET()
                    return
                self.send_response(302)
                self.send_header("Location", "/small")
                self.send_header("Content-Length", "0")
                self.end_headers()

        return loopback(self, Hops), asked

    @contextlib.contextmanager
    def connections(self):
        """The timeout each connection is opened with, in order (http.client hands it to socket.create_connection)."""
        opened, create = [], socket.create_connection

        def spy(address, timeout=None, *a, **kw):
            opened.append(timeout)
            return create(address, timeout, *a, **kw)

        with unittest.mock.patch.object(socket, "create_connection", spy):
            yield opened

    def test_the_second_hop_gets_the_time_left(self):
        t = FakeTime()
        base, asked = self.origin(t, takes=25.0)
        with self.connections() as opened, polite.within(t.now + 30.0, t.clock), DIRECT(base + "/hop", timeout=self.TIMEOUT) as res:
            self.assertEqual((res.status, res.read()), (200, b"hello"))
        self.assertEqual(asked, ["/hop", "/small"])
        self.assertEqual(opened, [self.TIMEOUT, 5.0])  # 30 s at the start, 25 s gone at the redirect: 5 s, not another 20

    def test_a_hop_with_more_than_a_timeout_left_keeps_the_timeout(self):
        t = FakeTime()
        base, asked = self.origin(t, takes=5.0)
        with self.connections() as opened, polite.within(t.now + 30.0, t.clock), DIRECT(base + "/hop", timeout=self.TIMEOUT) as res:
            self.assertEqual(res.read(), b"hello")
        self.assertEqual(opened, [self.TIMEOUT, self.TIMEOUT])  # 25 s left: the clamp is a minimum, never a longer timeout

    def test_a_redirect_past_the_deadline_opens_no_second_connection(self):
        t = FakeTime()
        base, asked = self.origin(t, takes=31.0)
        with self.connections() as opened, polite.within(t.now + 30.0, t.clock), self.assertRaises(urllib.error.URLError) as caught:
            DIRECT(base + "/hop", timeout=self.TIMEOUT)
        self.assertRegex(polite.connect_failure(caught.exception), "deadline passed before the connection was opened")
        self.assertEqual((asked, opened), (["/hop"], [self.TIMEOUT]))  # the target was never asked

    def test_the_control_urllibs_own_handlers_give_the_second_hop_a_fresh_timeout(self):
        """What the bounded handlers change: the same redirect through urllib's own, inside the same attempt."""
        t = FakeTime()
        base, asked = self.origin(t, takes=25.0)
        with self.connections() as opened, polite.within(t.now + 30.0, t.clock), PLAIN(base + "/hop", timeout=self.TIMEOUT) as res:
            self.assertEqual(res.read(), b"hello")
        self.assertEqual(opened, [self.TIMEOUT, self.TIMEOUT])

    def test_through_the_client_a_redirect_into_the_deadline_ends_the_attempt(self):
        """End to end: the client's own deadline (the reserve's), a redirect that arrives after it, no retry
        that fits: RetryLater naming the deadline, the target never asked, nothing slept."""
        t = FakeTime()
        base, asked = self.origin(t, takes=130.0)
        ctx = Left(t, 150.0)  # exactly the floor: one 120 s timeout and MIN_FINISH_S, so the attempt's deadline is 120 s off
        c = polite.PoliteClient(min_interval=0.0, clock=t.clock, sleep=t.sleep, wall_clock=lambda: 1_700_000_000.0, budget=polite.Budget(ctx, polite.least_reserve(120.0)), opener=DIRECT)
        with self.connections() as opened, self.assertRaisesRegex(polite.RetryLater, "deadline passed before the connection was opened"), self.assertLogs("ingest", "WARNING"):
            c.get(base + "/hop")
        self.assertEqual((asked, opened, t.slept), (["/hop"], [120.0], []))


def throwaway_certificate(test: unittest.TestCase) -> tuple[ssl.SSLContext, ssl.SSLContext] | None:
    """(a server context, a client context that trusts it) for 127.0.0.1, from a self-signed certificate made
    now in a temporary directory with the `openssl` command and removed with the test; None without the
    command. The standard library can't make a key, no dependency is added for it and none is committed."""
    import shutil
    import subprocess

    exe = shutil.which("openssl")
    if exe is None:
        return None
    tmp = tempfile.TemporaryDirectory()
    test.addCleanup(tmp.cleanup)
    key, cert = str(Path(tmp.name) / "key.pem"), str(Path(tmp.name) / "cert.pem")
    made = subprocess.run(
        [exe, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"],
        capture_output=True,
        timeout=60,
    )
    if made.returncode != 0:
        return None  # an openssl too old for -addext: the socket-level tests below still cover the HTTPS classes
    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.load_cert_chain(cert, key)
    return server, ssl.create_default_context(cafile=cert)


class HttpsUnderTheDeadline(unittest.TestCase):
    """Production asks only https URLs, so the deadline's reader must be on
    that path: the bounded opener's HTTPS handler, the bounded HTTPS
    connection class and its response class. Dropping the handler from the
    opener or the HTTPS entry from polite._BOUNDED fails these."""

    def test_the_default_opener_opens_https_through_the_bounded_classes(self):
        import http.client as hc

        handlers = polite.urlopen.__self__.handlers
        https = [h for h in handlers if isinstance(h, urllib.request.HTTPSHandler)]
        self.assertEqual([type(h) for h in https], [polite.BoundedHTTPSHandler])  # the only handler for https, and ours
        self.assertEqual([type(h) for h in handlers if isinstance(h, urllib.request.HTTPHandler)], [polite.BoundedHTTPHandler])
        self.assertIs(polite._BOUNDED[hc.HTTPSConnection], polite._BoundedHTTPSConnection)
        self.assertIs(polite._BOUNDED[hc.HTTPConnection], polite._BoundedHTTPConnection)
        for cls, base in ((polite._BoundedHTTPSConnection, hc.HTTPSConnection), (polite._BoundedHTTPConnection, hc.HTTPConnection)):
            self.assertTrue(issubclass(cls, base))
            self.assertIs(cls.response_class, polite._BoundedResponse)
        # What the handler hands urllib's do_open for an https request: the bounded HTTPS class, with its TLS context.
        seen = []

        def do_open(handler, http_class, req, **kw):
            seen.append((http_class, sorted(kw)))
            raise urllib.error.URLError("stopped here")

        with unittest.mock.patch.object(urllib.request.AbstractHTTPHandler, "do_open", do_open), self.assertRaises(urllib.error.URLError):
            polite.bounded_opener(urllib.request.ProxyHandler({}))("https://127.0.0.1:9/f", timeout=1)
        self.assertEqual(seen, [(polite._BoundedHTTPSConnection, ["context"])])

    def over_a_socket_pair(self, feed):
        """An opener for https URLs whose connection is one end of a socket pair in place of a TLS connection
        (so no certificate is needed): everything above the socket is the real https path, urllib's handler and
        the bounded HTTPS connection and response. `feed(server_end, stop)` plays the origin on the other end."""
        import threading

        stop = threading.Event()
        self.addCleanup(stop.set)
        test = self

        def connect(conn):
            polite._cut_to_attempt(conn)
            ours, theirs = socket.socketpair()
            ours.settimeout(conn.timeout)
            conn.sock = ours

            def origin():
                with theirs:
                    try:
                        theirs.settimeout(5)
                        while b"\r\n\r\n" not in theirs.recv(65536):
                            pass
                        feed(theirs, stop)
                    except OSError:
                        pass  # the client hung up at its deadline

            thread = threading.Thread(target=origin, daemon=True)
            thread.start()
            test.addCleanup(thread.join, 2)

        # Patched on the bounded HTTPS class only: were the request opened as anything else, it would try a real
        # connection to port 9 and fail as a refused connection, not as what the tests below expect.
        p = unittest.mock.patch.object(polite._BoundedHTTPSConnection, "connect", connect)
        p.start()
        self.addCleanup(p.stop)
        return polite.bounded_opener(urllib.request.ProxyHandler({}))

    def test_an_https_response_is_read_through_the_deadlines_reader(self):
        import time

        opener = self.over_a_socket_pair(lambda s, stop: s.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello"))
        with polite.within(time.monotonic() + 30, time.monotonic), opener("https://127.0.0.1:9/f", timeout=5) as res:
            self.assertIsInstance(res.fp.raw, polite._DeadlineReader)
            self.assertEqual((res.status, res.read()), (200, b"hello"))
        c = polite.PoliteClient(min_interval=0.0, budget=polite.Budget(_Lambda(), 200.0), opener=opener)
        self.assertEqual(c.get("https://127.0.0.1:9/f").body, b"hello")

    def test_trickled_https_headers_end_at_the_deadline(self):
        import time

        def feed(s, stop):
            s.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n")
            for _ in range(70):  # fourteen seconds unless stopped
                s.sendall(b"a")
                if stop.wait(0.2):
                    return

        c = polite.PoliteClient(min_interval=0.0, max_retries=0, timeout=1.0, budget=polite.Budget(_Ends(1.5 + polite.MIN_FINISH_S), 1.0 + polite.MIN_FINISH_S), opener=self.over_a_socket_pair(feed))
        began = time.monotonic()
        with self.assertRaisesRegex(polite.RetryLater, "TimeoutError: the response was still arriving at the attempt's deadline"), self.assertLogs("ingest", "WARNING"):
            c.get("https://127.0.0.1:9/f")
        took = time.monotonic() - began
        self.assertGreaterEqual(took, 1.2)
        self.assertLess(took, HeadersUnderTheDeadline.CUT_WITHIN_S)  # cut, not waited out (fourteen seconds); see CUT_WITHIN_S

    def test_real_tls_whole_and_trickled(self):
        # The same over a real TLS connection on loopback: the handshake, an SSLSocket under the reader, a whole
        # answer and a trickled one. Needs the openssl command for a throwaway certificate; the tests above don't.
        import time

        made = throwaway_certificate(self)
        if made is None:
            self.skipTest("no openssl command to make a throwaway certificate (the socket-level https tests ran)")
        server, trust = made
        opener = polite.bounded_opener(urllib.request.ProxyHandler({}), context=trust)
        whole = trickling_origin(self, b"", 0.0, prompt=b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello", tls=server)
        with polite.within(time.monotonic() + 30, time.monotonic), opener(whole, timeout=5) as res:
            self.assertIsInstance(res.fp.raw, polite._DeadlineReader)
            self.assertIsInstance(res.fp.raw._sock, ssl.SSLSocket)
            self.assertEqual(res.read(), b"hello")
        c = polite.PoliteClient(min_interval=0.0, budget=polite.Budget(_Lambda(), 200.0), opener=opener)
        self.assertEqual(c.get(whole).body, b"hello")
        slow = trickling_origin(self, HeadersUnderTheDeadline.SLOW_HEAD, 0.2, prompt=b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n", tls=server)
        c = polite.PoliteClient(min_interval=0.0, max_retries=0, timeout=1.0, budget=polite.Budget(_Ends(1.5 + polite.MIN_FINISH_S), 1.0 + polite.MIN_FINISH_S), opener=opener)
        began = time.monotonic()
        with self.assertRaisesRegex(polite.RetryLater, "TimeoutError: the response was still arriving at the attempt's deadline"), self.assertLogs("ingest", "WARNING"):
            c.get(slow)
        self.assertLess(time.monotonic() - began, HeadersUnderTheDeadline.CUT_WITHIN_S)


class TheFloorCountsThePacing(unittest.TestCase):
    """The look at the time left and the request are one step: the pause pacing makes between them is counted."""

    def test_a_request_whose_pacing_pause_would_take_it_under_the_floor_is_not_asked(self):
        t = FakeTime()
        ctx = Left(t, 500.0)
        server = FakeServer(FakeResponse(b"a"), FakeResponse(b"b"))
        c, _ = client(server, t, budget=polite.Budget(ctx, 150.0))
        t.now = ctx.ends - 150.5  # the floor (120 + 30) and half a second
        c.get("https://x/1")
        # Still 150.5 s: enough by itself, not once the 1 s pause since the last request is over.
        with self.assertRaises(polite.NotAsked):
            c.get("https://x/2")
        self.assertEqual((len(server.requests), t.slept), (1, []))  # not asked, and not waited for either
        t.now = ctx.ends - 151.0  # the pause is now 0.5 s: 150.5 s left when the request starts
        c._last = t.now - 0.5
        self.assertEqual(c.get("https://x/2").body, b"b")
        self.assertEqual(t.slept, [0.5])
        self.assertGreaterEqual(ctx.left(), 150.0)

    def test_not_asked_is_a_retry_later(self):
        self.assertTrue(issubclass(polite.NotAsked, polite.RetryLater))
        self.assertFalse(issubclass(polite.NotAsked, polite.TruncatedDownload))


if __name__ == "__main__":
    unittest.main()
