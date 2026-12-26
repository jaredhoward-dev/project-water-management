"""The ingest job's one HTTP client, polite by construction (issue #604, "The rule" 5).

- One descriptive User-Agent with a contact address (`INGEST_CONTACT`).
- Conditional GETs (If-None-Match / If-Modified-Since); a 304 is a skip.
- Range requests (`byte_range`), for reading a few pixels of a TIFF
  (verify_copy.py), paced like every other request.
- Pacing: at most one request every `min_interval` seconds (1 by default),
  retries included, so the job never runs more than one request at a time.
- 429 and 503 honour `Retry-After` (seconds or an HTTP date), up to
  `max_retries` times; a wait longer than `max_wait`, or one `may_retry`
  refuses (the Lambda's time budget, "The time bound" below), gives up with `RetryLater` instead of
  sleeping past the Lambda's budget. Each 429/503 is logged (warning) with its
  status, the attempt and the Retry-After received (or "absent"), and the
  `RetryLater` message names that Retry-After too, so a failed backfill says
  what CHC asked for (2026-10-31). The backfill state machine retries
  `RetryLater` with long waits (infra/ingest_backfill.tf).
- **A 403 raises `StopRun` at once and is never retried**: CHC bans by
  volume (2026-10-25), and the run must stop and alert, not keep knocking.
- **A body that ends early is a failed request, not a file.** When the
  response has a `Content-Length` (and no `Content-Encoding`), the bytes
  received must match it, for a 200 and for a 206's part alike; a short body,
  or a connection that breaks mid-body (`IncompleteRead`, a reset, a timeout,
  a TLS EOF), is retried like a 503 without `Retry-After`: paced, counted,
  backing off `truncated_backoff` (default `default_backoff`) doubling, up to
  `max_retries` times and only while `may_retry` allows (the Lambda's
  time budget), then `TruncatedDownload`. http.client's `read(amt)` returns a
  short body without raising when the server closes early, so without this a
  dropped connection reached the NetCDF reader as a truncated file (the
  1986-08 backfill, 2026-10-30).
- **A connection that can't be opened is retried the same way.** A reset, a
  refusal, a timeout or a TLS EOF before any response (urlopen's `URLError`
  around it, or the bare error from reading the status line), and a DNS
  lookup that answers "try again" (EAI_AGAIN), back off like a body that
  ended early: paced, counted in the same `max_retries`, `truncated_backoff`
  doubling, and only while `max_wait` and `may_retry` allow; then a
  plain `RetryLater` whose message and `__cause__` name the error, each
  attempt logged (warning). One reset on connect ended an IMERG Final run
  with an unhandled `URLError` (2026-12-10). Not retried, raised as before:
  a certificate that fails verification (never retried, never accepted), any
  other TLS error (a protocol or cipher mismatch is ours to fix), a name
  that doesn't resolve, and every other `URLError`/`OSError`.
- **The time bound (one rule, every product).** No attempt may start unless
  the invocation can outlast it and still end cleanly: an attempt can hang
  for one `timeout`, and the job then needs time to write what it fetched
  and release its lease. Three checks keep that true:
  1. *Every retry*, whatever caused it (429/503, a short body, a connection
     that can't be opened), asks `may_retry` for the wait **plus one request
     `timeout`**. A host that answered a 429 or cut a body short can hang on
     the next attempt as well, so the wait alone is not what a retry costs.
  2. *No request starts*, a first attempt included, with under one `timeout`
     plus `MIN_FINISH_S` left (`Budget.fits`): `get` raises `RetryLater`
     without asking. This is the floor under whatever a job asks between its
     own gates (each request of an ECMWF step, the other copy's, the CDS
     result download; cdsjob.LiveCds._call keeps the same floor for the CDS
     API's 60 s calls).
  3. *The job's own gate comes first* (`Budget.allows(0)`: at least
     `reserve_s` left, a clean stop), so a job's reserve must hold one
     `timeout` plus `MIN_FINISH_S`. A client given its `budget` refuses to be built with a
     smaller reserve (`ValueError`), and test_time_bounds.py checks every
     product's numbers against infra/ingest.tf's Lambda timeout.
  A job that runs in the Lambda gives its client its `budget`; without one
  (a command line run) nothing bounds the retries but `max_retries`.
- **An attempt's body has a deadline** (with a `budget`). `timeout` is
  urllib's, per socket operation, so a body that trickles in (a few bytes
  every 100 s) could run one attempt for hours. Each attempt may read its
  body until the invocation is down to what the job's reserve holds besides
  one request (`reserve_s - timeout`, at least MIN_FINISH_S: the job's work
  after a download), and for at least one `timeout` from its start (what
  the floor above already paid for): `_attempt_deadline`. So a body started
  early has all the time the invocation can spare (a slow but healthy
  350 MiB CHIRPS file is not cut at 120 s), and one started at the gate has
  one `timeout`. The body is read one socket read at a time (`read1`), the
  deadline is looked at before each, and the socket's own timeout is cut to
  the time left to it, so the read in flight ends there too. A body past its
  deadline is a body that ended early: `TruncatedDownload` unless a retry
  still fits (it can't, when the deadline was the reserve's). Still per
  socket operation, not bounded as a whole: opening the connection, the TLS
  handshake and the response's status line and headers (urlopen returns
  only after them).
- **`dest` is the whole file or nothing.** The body streams to
  `<dest>.part` beside it and is renamed onto `dest` only when it is
  complete (same directory, so one filesystem: an atomic replace). A short
  body, a deadline, a retry that gives up, a 403 and any other error remove
  the part; `dest` is never created or changed by a failed `get` (a 304
  leaves it as it was too).

Stdlib `urllib` only. The clock, the sleep and the opener are injectable so
the tests never touch the network or wait.
"""

from __future__ import annotations

import email.utils
import http.client
import logging
import os
import socket
import ssl
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Callable

log = logging.getLogger("ingest")

USER_AGENT = "water-management-ingest/1 (+https://github.com/jaredhoward-dev/project-water-management)"


class StopRun(Exception):
    """The upstream refused us (403): stop the whole run and alert. Never retry."""

    def __init__(self, url: str, status: int = 403):
        super().__init__(f"{url} answered HTTP {status}: stopping the run (never retried; issue #604)")
        self.url = url
        self.status = status


class RetryLater(Exception):
    """The upstream asked us to wait longer than this run can, or kept asking."""


class TruncatedDownload(RetryLater):
    """The body kept ending before its Content-Length (or the connection broke
    mid-body) after every retry. Its class name is the error the backfill
    state machine retries (infra/ingest_backfill.tf)."""


#: A connection that breaks while the body is read: retried as a truncation.
#: Not OSError at large, which would also retry a full disk.
_BODY_ERRORS = (http.client.IncompleteRead, ConnectionError, TimeoutError, ssl.SSLError)


#: What opening a request can raise before any response (see connect_failure).
_CONNECT_ERRORS = (urllib.error.URLError, ConnectionError, TimeoutError, ssl.SSLError)

#: TLS errors that are the connection going away (during the handshake or
#: before the status line), not a disagreement a retry can't settle.
_TLS_DROPPED = (ssl.SSLEOFError, ssl.SSLZeroReturnError, ssl.SSLSyscallError)


def connect_failure(e: BaseException) -> str | None:
    """Why opening the request failed, when asking again later may work; None
    when it can't (the caller re-raises `e` untouched).

    Transient: a reset, refused, aborted or closed connection
    (ConnectionError; http.client's RemoteDisconnected is one), a timeout, a
    TLS EOF, and a DNS lookup answering EAI_AGAIN ("temporary failure"), bare
    or as the reason of urlopen's URLError. Not transient: a certificate that
    fails verification (checked first: retrying must never turn it into a
    success), any other ssl.SSLError (protocol, cipher or alert: ours to
    fix), any other DNS answer (EAI_NONAME is a wrong host name, a
    configuration error a retry would only hide), a URLError whose reason is
    text (an unknown scheme, no host), and OSError at large."""
    if isinstance(e, urllib.error.HTTPError):
        return None
    if isinstance(e, urllib.error.URLError):
        e = e.reason
        if not isinstance(e, BaseException):
            return None
    if isinstance(e, ssl.SSLCertVerificationError):
        return None
    if isinstance(e, socket.gaierror):
        transient = e.errno == socket.EAI_AGAIN
    elif isinstance(e, ssl.SSLError):
        transient = isinstance(e, _TLS_DROPPED)
    else:
        transient = isinstance(e, (ConnectionError, TimeoutError))
    return f"{type(e).__name__}: {e}" if transient else None


def expected_length(headers) -> int | None:
    """The body's length from Content-Length, or None when it can't be checked
    (absent, unreadable, or a Content-Encoding an opener might decode)."""
    enc = (headers.get("Content-Encoding") or "").strip().lower()
    if enc not in ("", "identity"):
        return None
    value = (headers.get("Content-Length") or "").strip()
    return int(value) if value.isdigit() else None


#: The least a job keeps, beyond one request `timeout`, of an invocation's time
#: before it starts an attempt: what ending cleanly takes once the attempt
#: has returned or given up (a state or manifest write, releasing the lease,
#: the metric). A job whose ending takes longer holds back more.
MIN_FINISH_S = 30.0


def least_reserve(timeout: float) -> float:
    """The smallest `Budget.reserve_s` a client with this request `timeout` accepts."""
    return timeout + MIN_FINISH_S


class Budget:
    """An invocation's time left (context.get_remaining_time_in_millis), or
    unlimited without a context (a command line run).

    `reserve_s`: the job starts no attempt with less than this left
    (`allows(0)`), and waits before a retry only while the wait still leaves
    it (`allows(wait)`). It must cover one request `timeout` (an attempt that
    hangs) plus the job's own ending: PoliteClient checks that
    (least_reserve)."""

    def __init__(self, context=None, reserve_s: float = 0.0):
        self.context = context
        self.reserve_s = reserve_s

    def remaining_s(self) -> float | None:
        if self.context is None:
            return None
        return self.context.get_remaining_time_in_millis() / 1000.0

    def allows(self, wait_s: float) -> bool:
        left = self.remaining_s()
        return left is None or left - wait_s >= self.reserve_s

    def fits(self, attempt_s: float) -> bool:
        """Whether one request that can hang for `attempt_s` may start now:
        the time left holds it and MIN_FINISH_S. Lower than any reserve
        (least_reserve), so a job's own gate stops it first; this is the
        floor under every request a job makes between its gates."""
        left = self.remaining_s()
        return left is None or left >= attempt_s + MIN_FINISH_S


class AttemptDeadline(Exception):
    """An attempt's body was still arriving at its deadline (read_chunks).
    The client treats it as a body that ended early."""


def _socket_of(res):
    """The open socket under an http.client response (`res.fp` is the
    buffered reader socket.makefile gave, its `raw` a socket.SocketIO), or
    None: for anything else (the tests' in-memory responses), and once the
    response has closed it. http.client closes `res.fp` (sets it to None)
    the moment it hands over a body's last bytes, and that closes the socket
    itself, since urllib dropped its own reference when it returned the
    response; so the answer changes during a read loop and is asked for
    before every read, never kept. Private attributes of the standard
    library: test_polite.RealSocketsThatComplete reads whole bodies from a
    loopback server to prove this on the Python we run."""
    fp = getattr(res, "fp", None)
    if fp is None or getattr(fp, "closed", False):
        return None
    sock = getattr(getattr(fp, "raw", None), "_sock", None)
    if sock is None or sock.fileno() < 0:  # closed under us: nothing to set a timeout on
        return None
    return sock


def read_chunks(res, deadline: float | None, clock: Callable[[], float], timeout: float, size: int = 1 << 20):
    """The body of `res`, one socket read at a time, until `deadline` on
    `clock` (None: no deadline). Before every read the time left is checked
    (AttemptDeadline once there is none) and the socket's timeout is cut to
    it, so no read, the one in flight included, outlasts the deadline; a
    read that times out raises TimeoutError as ever. `read1` returns what one
    read of the socket gave: `read(size)` would wait inside http.client until
    a slow body had filled `size`.

    The socket is looked up before each read (_socket_of) and only an open
    one is touched: after a body's last bytes http.client has closed it, and
    the read that follows (which returns b"" without the socket) is what ends
    the loop, for a Content-Length body, a chunked one and an empty one
    alike. Setting the timeout on the socket found before the first read
    raised `OSError: [Errno 9] Bad file descriptor` at the end of every whole
    body (2026-12-25, caught in review). No OSError is caught here or classed
    as a body error because of it: with the socket left alone none is
    expected, and a real fault (a socket or a disk) must stay visible."""
    read = getattr(res, "read1", None) or res.read
    while True:
        if deadline is not None:
            left = deadline - clock()
            if left <= 0:
                raise AttemptDeadline()
            sock = _socket_of(res)
            if sock is not None:
                sock.settimeout(min(timeout, left))
        chunk = read(size)
        if not chunk:
            return
        yield chunk


def discard(path: str) -> None:
    """Remove a part file, if there is one."""
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass  # nothing was written, so there is nothing to remove


class HttpError(Exception):
    def __init__(self, url: str, status: int):
        super().__init__(f"{url} answered HTTP {status}")
        self.url = url
        self.status = status


@dataclass
class Response:
    url: str
    status: int
    not_modified: bool
    etag: str | None
    last_modified: str | None
    size: int | None
    body: bytes | None  # None on a 304, or when written to `dest`


def user_agent(contact: str | None) -> str:
    contact = (contact or "").strip()
    return f"{USER_AGENT[:-1]}; {contact})" if contact else USER_AGENT


def retry_after_seconds(value: str | None, now: Callable[[], float] = time.time) -> float | None:
    """Retry-After as seconds from now: delta-seconds or an HTTP date; None if absent or unreadable."""
    if value is None:
        return None
    value = value.strip()
    if value.isdigit():
        return float(value)
    try:
        when = email.utils.parsedate_to_datetime(value)
    except (TypeError, ValueError):
        return None
    if when is None:
        return None
    return max(0.0, when.timestamp() - now())


class PoliteClient:
    def __init__(
        self,
        contact: str | None = None,
        min_interval: float = 1.0,
        max_retries: int = 3,
        max_wait: float = 300.0,
        default_backoff: float = 30.0,
        truncated_backoff: float | None = None,
        may_retry: Callable[[float], bool] | None = None,
        budget: Budget | None = None,
        timeout: float = 120.0,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
        wall_clock: Callable[[], float] = time.time,
        opener: Callable = urllib.request.urlopen,
    ):
        self.user_agent = user_agent(contact)
        self.min_interval = min_interval
        self.max_retries = max_retries
        self.max_wait = max_wait
        self.default_backoff = default_backoff
        self.truncated_backoff = default_backoff if truncated_backoff is None else truncated_backoff
        if budget is not None:
            # The time bound's second half (module docstring): the job's own
            # gate on a first attempt (budget.allows(0)) must leave room for
            # an attempt that hangs and for the job's ending.
            if may_retry is not None:
                raise ValueError("give the client a budget or a may_retry, not both")
            if budget.reserve_s < least_reserve(timeout):
                raise ValueError(
                    f"a reserve of {budget.reserve_s:.0f} s is under one request timeout ({timeout:.0f} s) plus {MIN_FINISH_S:.0f} s to end cleanly: "
                    "an attempt that hangs would outlive the invocation"
                )
            may_retry = budget.allows
        self.budget = budget
        self.may_retry = may_retry
        self.timeout = timeout
        self.clock = clock
        self.sleep = sleep
        self.wall_clock = wall_clock
        self.opener = opener
        self._last: float | None = None
        self.requests = 0

    def _pace(self) -> None:
        if self._last is not None:
            wait = self._last + self.min_interval - self.clock()
            if wait > 0:
                self.sleep(wait)
        self._last = self.clock()

    def _no_time_for(self, wait: float) -> bool:
        """The time bound's first half (module docstring), the one place every
        retry is weighed: it costs the wait and, from a host that hangs, up
        to one more `timeout`. True when the invocation can't afford that."""
        return self.may_retry is not None and not self.may_retry(wait + self.timeout)

    def _attempt_deadline(self) -> float | None:
        """When, on `clock`, the attempt starting now must have its whole body
        (module docstring, "An attempt's body has a deadline"); None without
        a budget or a context. The later of: one `timeout` from now (the
        floor paid for it), and the moment the invocation is down to what
        the reserve holds besides one request."""
        left = self.budget.remaining_s() if self.budget is not None else None
        if left is None:
            return None
        after = self.budget.reserve_s - self.timeout  # >= MIN_FINISH_S (__init__)
        return self.clock() + max(self.timeout, left - after)

    def _stream(self, res, part: str, deadline: float | None) -> int:
        """Copy the body to `part` (truncating whatever an earlier attempt left) and return its size."""
        size = 0
        with open(part, "wb") as out:
            for chunk in read_chunks(res, deadline, self.clock, self.timeout):
                out.write(chunk)
                size += len(chunk)
        return size

    def get(
        self,
        url: str,
        etag: str | None = None,
        last_modified: str | None = None,
        dest: str | None = None,
        byte_range: tuple[int, int] | None = None,
    ) -> Response:
        """GET `url`, conditionally when `etag`/`last_modified` are given.
        With `dest`, the body streams to that file instead of memory: through
        `<dest>.part`, renamed onto `dest` once the body is whole, so `dest`
        is never a partial file and a failed `get` leaves none behind. With
        `byte_range` (first, last), inclusive, only those bytes are asked for
        (`Range`; a 206 answers it, and a server may clip it at the end of the
        file). A server that ignores Range answers 200 with the whole body:
        the caller slices it (verify_copy.py does)."""
        headers = {"User-Agent": self.user_agent}
        if byte_range is not None:
            first, last = byte_range
            if not 0 <= first <= last:
                raise ValueError(f"byte range {byte_range} is not first <= last")
            headers["Range"] = f"bytes={first}-{last}"
        if etag:
            headers["If-None-Match"] = etag
        if last_modified:
            headers["If-Modified-Since"] = last_modified
        # The time bound's floor: no request, a first attempt included, starts
        # without room to hang for one timeout and still end cleanly.
        if self.budget is not None and not self.budget.fits(self.timeout):
            raise RetryLater(f"{url} was not asked: under {self.timeout + MIN_FINISH_S:.0f} s of this invocation is left, and a request can hang for {self.timeout:.0f} s")
        part = None if dest is None else f"{dest}.part"
        attempt = 0
        try:
            while True:
                self._pace()
                self.requests += 1
                req = urllib.request.Request(url, headers=headers, method="GET")
                deadline = self._attempt_deadline()
                try:
                    with self.opener(req, timeout=self.timeout) as res:
                        status = getattr(res, "status", 200)
                        h = res.headers
                        if status == 304:
                            return Response(url, 304, True, h.get("ETag"), h.get("Last-Modified"), None, None)
                        expected = expected_length(h)
                        try:
                            if part is not None:
                                size = self._stream(res, part, deadline)
                                body = None
                            else:
                                body = b"".join(read_chunks(res, deadline, self.clock, self.timeout))
                                size = len(body)
                            short = expected is not None and size != expected
                            why = f"{size} of {expected} bytes" if short else None
                        except AttemptDeadline:
                            short, why = True, "the body was still arriving at the attempt's deadline"
                        except _BODY_ERRORS as e:
                            short, why = True, f"{type(e).__name__} mid-body"
                        if not short:
                            if part is not None:
                                os.replace(part, dest)
                            return Response(url, status, False, h.get("ETag"), h.get("Last-Modified"), size, body)
                    attempt += 1
                    wait = self.truncated_backoff * 2 ** (attempt - 1)
                    if attempt > self.max_retries or wait > self.max_wait or self._no_time_for(wait):
                        raise TruncatedDownload(f"{url} ended early ({why}) after {attempt - 1} retries")
                    self.sleep(wait)
                    continue
                except urllib.error.HTTPError as e:
                    e.close()  # release the connection; the error body is never read
                    status = e.code
                    if status == 304:
                        return Response(url, 304, True, e.headers.get("ETag"), e.headers.get("Last-Modified"), None, None)
                    if status == 403:
                        raise StopRun(url) from None
                    if status in (429, 503):
                        attempt += 1
                        raw = e.headers.get("Retry-After") if e.headers is not None else None
                        asked = "absent" if raw is None else repr(raw.strip())
                        log.warning("%s answered HTTP %d (attempt %d of %d), Retry-After %s", url, status, attempt, self.max_retries + 1, asked)
                        if attempt > self.max_retries:
                            raise RetryLater(f"{url} still answered HTTP {status} after {self.max_retries} retries (Retry-After {asked})") from None
                        wait = retry_after_seconds(raw, self.wall_clock)
                        if wait is None:
                            wait = self.default_backoff * 2 ** (attempt - 1)
                        if wait > self.max_wait:
                            raise RetryLater(f"{url} answered HTTP {status} and asked us to wait {wait:.0f} s (over {self.max_wait:.0f} s; Retry-After {asked})") from None
                        if self._no_time_for(wait):
                            raise RetryLater(f"{url} answered HTTP {status}; no time left in this invocation to wait {wait:.0f} s and ask again (up to {self.timeout:.0f} s; Retry-After {asked})") from None
                        self.sleep(wait)
                        continue
                    raise HttpError(url, status) from None
                except _CONNECT_ERRORS as e:
                    # No response at all: the connection was not opened, or went
                    # away before the status line. (A break mid-body is caught
                    # above; TruncatedDownload and HTTPError never reach here.)
                    cause = connect_failure(e)
                    if cause is None:
                        raise
                    attempt += 1
                    log.warning("%s could not be reached (attempt %d of %d): %s", url, attempt, self.max_retries + 1, cause)
                    if attempt > self.max_retries:
                        raise RetryLater(f"{url} could still not be reached after {self.max_retries} retries ({cause})") from e
                    wait = self.truncated_backoff * 2 ** (attempt - 1)
                    if wait > self.max_wait:
                        raise RetryLater(f"{url} could not be reached ({cause}); the next wait, {wait:.0f} s, is over {self.max_wait:.0f} s") from e
                    if self._no_time_for(wait):
                        raise RetryLater(f"{url} could not be reached ({cause}); no time left in this invocation to wait {wait:.0f} s and ask again (up to {self.timeout:.0f} s)") from e
                    self.sleep(wait)
                    continue
        finally:
            # Whatever ended it (a short body given up on, a deadline, a 403,
            # a full disk, an interrupt): no part file stays. After a
            # success it has been renamed and there is nothing to remove.
            if part is not None:
                discard(part)
