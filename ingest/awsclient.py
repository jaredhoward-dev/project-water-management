"""Every boto3 client the ingest code builds, with its time bound.

botocore's defaults (1.44, read from the installed source: `Config`'s
`connect_timeout` and `read_timeout` default to endpoint.DEFAULT_TIMEOUT,
60 s each, and with no `retries` the mode is `standard` with
retries.standard.DEFAULT_MAX_ATTEMPTS, 3 attempts in all) let one call to a
service that has stopped answering take 3 x (60 + 60) s and its pauses: six
minutes of a 900 s Lambda (infra/ingest.tf `ingest_timeout_s`), far past
what polite.py's time bound leaves a job to end cleanly (`MIN_FINISH_S`,
30 s: a state or manifest write, releasing the lease, the metric). So no
module calls `boto3.client` itself: they call `client()` here
(test_awsclient.py reads the sources and fails on any other use of boto3).

**The Lambda's numbers** (`client`):

- `connect_timeout` 2 s (`CONNECT_TIMEOUT_S`). The endpoints are in the
  Lambda's own region and connect in milliseconds; 2 s still lets one lost
  SYN be sent again (after 1 s) and answered.
- `read_timeout` 6 s (`READ_TIMEOUT_S`): the longest silence allowed on an
  open connection, per socket read. The calls are small (JSON state and
  lease objects, one metric, one secret, a listing page) or S3 bodies of a
  few MiB that arrive as a stream of reads; S3 and CloudWatch answer these
  in well under a second, so six is a fault, not a slow day.
- `retries={"total_max_attempts": 2, "mode": "standard"}`
  (`TOTAL_ATTEMPTS`): the call and one retry, which is what absorbs a
  passing 500, a throttle or a reset. `total_max_attempts` counts the first
  request (`max_attempts` would count retries only); given in the Config, it
  and the mode win over AWS_MAX_ATTEMPTS, AWS_RETRY_MODE and the shared
  config file (botocore args.py, `_compute_retry_max_attempts`).
- Between the two attempts the standard mode pauses at most
  `RETRY_PAUSE_MAX_S`, 6 s: `rand() x min(scale x 2^(n-1), 20)` with scale 1
  after a throttle (0.05 otherwise), so under 1 s before the one retry, plus
  at most 5 s more when the service names an `x-amz-retry-after`
  (retries/standard.py, `ExponentialBackoff.delay_amount`).

**What one attempt can take**, read from the pinned sources (botocore
1.44.23, urllib3 2.8.0, the line numbers theirs; CPython 3.14's ssl.py).
botocore hands urllib3 the two numbers as `Timeout(connect=, read=)`
(args.py:171, endpoint.py:417, httpsession.py:319 and :349) and switches
urllib3's own retries off (httpsession.py:514), so an attempt is one pass
through `HTTPConnectionPool._make_request`. The connect timeout is not one
allowance for "connecting"; it is the socket's timeout through four phases
(connectionpool.py:465 sets it on the connection, and only :536 replaces
it with the read timeout, after the request has been sent):

1. **Connecting, once per address.** `create_connection` walks every
   address `getaddrinfo` returns and gives each its own socket and its own
   whole timeout (util/connection.py:60-73; a timeout is an OSError, so
   :78-81 goes on to the next address). `a` addresses that swallow the SYN
   cost `a x CONNECT_TIMEOUT_S`; one that refuses costs nothing, and the
   first that answers ends the walk. When all time out the attempt ends
   there as botocore's `ConnectTimeoutError` (connection.py:247-251,
   httpsession.py:548).
2. **The TLS handshake, once more.** The connected socket keeps that
   timeout and is wrapped as it is (connectionpool.py:1124-1125,
   connection.py:827 and :878, :1080, util/ssl_.py:481; ssl.py:1074 copies
   the timeout to the TLS socket and :1087 runs the handshake under it). The
   handshake has the timeout as a whole, not per record: CPython's
   `do_handshake` takes one deadline, which the trickled handshake in
   test_awsclient.py shows on the interpreter in use. A handshake that runs
   out surfaces as a *read* timeout naming the connect number
   (connectionpool.py:471-472 and :372-375: `Read timed out. (read
   timeout=2.0)`), which botocore wraps as its `ReadTimeoutError`
   (httpsession.py:550).
3. **Sending the request**, still under the connect timeout
   (connectionpool.py:499 comes before :536; connection.py:506 for a
   connection taken from the pool), per socket send. A send blocks only when
   the peer has stopped reading, so a request that fits the socket's buffer
   costs nothing; this phase is not in the formula and not bounded (below).
4. **`Expect: 100-continue`**, S3 only: a PUT or POST whose body is a file
   object (anything with `read`) gets the header (handlers.py:382-399,
   registered for `before-call.s3` at :1601), and the connection then waits
   up to 1 s for the interim response before sending the body anyway
   (awsrequest.py:124-129, `wait_for_read(self.sock, 1)`):
   `EXPECT_CONTINUE_WAIT_S`. Every body the ingest code puts today is
   `bytes` (zarrstore.py, lease.py, ecmwf_forecast.py), which gets no such
   header and goes out with the headers in one send (awsrequest.py:120-123);
   the second is counted all the same, so a file body added later stays
   inside the sum.

Then the response: `READ_TIMEOUT_S` for each socket read
(connectionpool.py:536, connection.py:627), so one for a service that
accepted the request and went silent.

**The sum** (`worst_call_s(addresses)`):

    attempt = addresses x CONNECT_TIMEOUT_S     connecting, each address that times out
            + CONNECT_TIMEOUT_S                 the TLS handshake
            + EXPECT_CONTINUE_WAIT_S            the wait for 100 Continue (a file body to S3)
            + READ_TIMEOUT_S                    the silence before the response
    call    = TOTAL_ATTEMPTS x attempt + (TOTAL_ATTEMPTS - 1) x RETRY_PAUSE_MAX_S

No single attempt reaches every term (one whose addresses all time out
never gets to the handshake); the sum is an upper bound that does not
depend on where the stall is. With one address timing out
(`ADDRESSES_ASSUMED`):

    2 x (1 x 2 + 2 + 1 + 6) + 6 = 28 s = WORST_CALL_S

inside `polite.MIN_FINISH_S` (30 s), the largest single piece of the time
every reserve holds back beyond its request timeout. **That is an
assumption, not a limit botocore or urllib3 keeps**: nothing caps the
addresses tried. Two timing out is 32 s, past `MIN_FINISH_S`; each more is
4 s (2 s in each attempt). Looked up from a laptop on 2026-12-26 (a name
lookup only, no AWS call; the Lambda's resolver may answer otherwise),
af-south-1's `s3.` name had 2 addresses, `monitoring.` 3 and
`secretsmanager.` 6 (3 IPv4 and 3 IPv6), so with every address of a
service black-holed the same sum is 32, 36 and 48 s. One is the case of a
single dead host still in the DNS answer, or of a service that accepts the
connection and then stalls, which is what the numbers are sized for; a
region none of whose addresses answer is not, and there every call of the
job hangs alike (below). test_awsclient.py builds the sum from the phases,
holds it to `MIN_FINISH_S`, checks the pause and the 1 s wait against the
installed botocore, reads the numbers back off a built client, counts the
attempts a silent loopback endpoint sees, and stalls a TLS handshake on
loopback to see which timeout ends it.

**What that does not bound.**

- More addresses timing out than `ADDRESSES_ASSUMED` (above; what it costs
  a run is `overrun_s`, below).
- The name lookup: `getaddrinfo` runs before any socket exists, with the
  resolver's own timeouts and no part in these numbers.
- Sending: each socket send has the connect timeout to itself, so a peer
  that takes a large body in dribbles is not cut, and one that stops
  reading for 2 s mid-body fails the attempt (the cost of the lower connect
  timeout: see ingest/README.md).
- The status line and headers after their first byte: the read timeout is
  per socket read, so headers that trickle in under 6 s a read are not cut
  (http.client reads them inside urllib3's `urlopen`, before any response
  exists to reach the socket through). The body after them is bounded: by
  the call's deadline when botocore reads it inside the call, by its own
  when it is a get_object body (both below). A paginator is one call a page.

**The invocation's gate** (`invocation`, `gated`, 2026-12-26). One call's
bound is not a run's: a job's ending makes several calls (the state or
manifest write, the lease's read and delete, the manifest read for the lag,
the metric), and each had the bound to itself. So every client the Lambda
uses is wrapped (`gated`: `client()` here wraps what it builds,
`zarrstore.S3Mirror` and `cloudwatch.CloudWatchSink` wrap what they are
given, a test's fake included), and `lambda_handler.handler` runs each event
inside `invocation(context)`. Inside it **no call starts with under
`GATE_S` (`WORST_CALL_S`, 28 s) of the Lambda's time left**: the wrapper
raises `NotCalled` (a `polite.RetryLater`) without calling, each page of a
paginator counted as the call it is. The ending therefore fits the time
left by construction, however many calls it makes: every call that starts
can run to its worst case, and one that could not is not made. Nothing is
reserved per call and no count of the ending's calls is kept by hand; a
healthy ending (tens of milliseconds a call) runs whole from
`polite.MIN_FINISH_S` (30 s). The calls of an ending must each START with
`GATE_S` left, so every job's reserve holds, besides one request timeout,
`GATE_S` and the time its work after the last download takes (each
module's `AFTER_DOWNLOAD_S`, the arithmetic beside its reserve;
test_time_bounds.py computes it for every job). One call's answer cannot
be had again, the CDS submit's request id: it starts only with its own
timeout and the calls that must follow left (cdsjob.SUBMIT_FLOOR_S, from
`polite.finish_s`), so the write that saves the id can always start. What a refused call
leaves, in the order an ending makes them:

- *The state or manifest write* raises `NotCalled`: the invocation fails as
  a `RetryLater` (the backfill state machine retries it; a scheduled run's
  next invocation continues). The chunks written without their manifest are
  written again by that run: a manifest names only what was whole.
- *The lease's release* (`lease._hold`) is skipped with a warning and the
  lease is left to its expiry (a product's 20 minutes; a host slot's, the
  holder's deadline plus a minute), which is what a killed run leaves too.
  It never masks the error the block ended with.
- *The lag metric and the answer's reads*, in every job: best effort. Each
  job publishes its lag through `cloudwatch.publish_lag` and reads the
  manifest or index for its answer through `cloudwatch.answer`; a read the
  gate refuses there (NotCalled, or a body cut at the Lambda's end,
  BodyTooSlow) is a warning and nulls in the answer (`lagDays`, `revision`,
  `finalThrough`/`prelimThrough`/`newestInit`), and `CloudWatchSink` skips
  its own call with a warning the same way. The run's work is saved by then,
  so the invocation succeeds and the lag alarm sees one missing datapoint.
  test_ending.py reads the sources: a job that calls a sink's `publish`
  itself, or reads the copy in its ending outside those two, fails it.

Everything else raises: a chunk, manifest, index or state write or read the
gate refuses is NotCalled, whichever job makes it.

Outside `invocation` (a command line run, a test that calls a job
directly) nothing is gated.

**A body has a deadline** (`BoundedBody`). `get_object`'s `Body` is read
after the call returns, each socket read with `READ_TIMEOUT_S` to itself.
The wrapper hands back the body inside a `BoundedBody`: its `read` starts a
timer for `BODY_S` (30 s; inside an invocation no later than
`READ_TIMEOUT_S` before the Lambda's end), and when it fires with the read
still going it **shuts the socket down** (`shutdown(SHUT_RDWR)`), reaching
it where botocore's own `set_socket_timeout` does (response.py:65 and :78,
compat.py:70: `_raw_stream._fp.fp.raw._sock`). That is a deadline: the
socket read in flight returns at once and no later one waits, however fast
the pieces were coming. (The first version lowered the socket's timeout to
50 ms instead, which is a bound on each read, not on the body: a stream
that delivered a piece more often than that was never cut.) The cut lands
when the timer thread runs, so at the deadline plus that thread's
scheduling, not a socket timeout later. Whatever the read then makes of it
(botocore's ResponseStreamingError or IncompleteReadError, a bare OSError,
or a return with what had arrived), `BoundedBody` raises `BodyTooSlow` (a
`polite.RetryLater`) whenever the cut was set, so a partial body never
passes for a whole one; a read that had just finished when the timer fired
is not cut (the two are under one lock). The cut connection is closed, the
body's and the pool's reference to it both: urllib3 closes a connection
whose read failed before releasing it (response.py:960-976), and
`BoundedBody` closes the one it held from before the read as well, so the
pool has only a connection with no socket, which it opens anew
(connectionpool.py:294-296). The timer is cancelled on every way out of
`read`. The body is still read through botocore's `read` (response.py:92),
so its length check and S3's checksum (httpchecksum.py:292,
`StreamingChecksumBody`) are kept; reading the raw stream piecewise would
have skipped them. A fake body without a socket is read as it is. Only
`read` is bounded (each call its own deadline; every caller reads the body
in one), not `iter_chunks` or `iter_lines`, which no module uses.
test_aws_gate.py cuts a body that trickles a piece every 5 ms from a
loopback endpoint, plain and over TLS.

**So does every body botocore reads itself** (`_Sender`): a listing page, a
secret, a write's or a metric's answer, an error document (get_object's
too). botocore reads these inside the call: `URLLib3Session.send` takes the
whole body before it returns when the operation does not stream
(httpsession.py:533-537), and `convert_to_response_dict` takes an error's
(endpoint.py:65-66), both through `AWSResponse.content` (awsrequest.py:579,
`raw.stream()`) with nothing but the per-read timeout, and nothing outside
the call holds the response meanwhile. The seam used is botocore's
documented `before-send` event (its docs, topics/events: the handler gets
the finalized, signed request and may return the `AWSResponse` that
fulfills it; endpoint.py:277-281). `client()` registers a handler that
sends the request through a `URLLib3Session` of its own, botocore's own
transport class built with the settings botocore gives its own
(args.py:363 and :581-594, endpoint.py `EndpointCreator`; the test compares
the two), asks it to leave the body unread (`stream_output` on a copy of
the request, the flag `send` looks at), and reads the body here, under the
timer that cuts a get_object body, **until `WORST_CALL_S` after the call
began**. So the body adds nothing to the sum: a call whose headers came in
time ends within the 28 s the gate held back for it, and `WORST_CALL_S` and
`GATE_S` are as they were. A call (or page) that is cut raises
`BodyTooSlow`, which botocore does not retry (retries/standard.py:470-473
retries its own transport errors), so the cut ends the call and not just
the attempt; a write that is cut may have landed, as with any read timeout.
A body that is lost before the deadline (a reset, a short body, a silence)
is retried only while the call still has one attempt's worst case left
(`worst_attempt_s`): the time that body took is in no sum, so a later retry
could end past the 28 s (a probe took 32.6 s, 2026-12-26).
What a read raises short of the deadline is given the names `send` gives it
(httpsession.py:540-560), and the length is checked as `send` has urllib3
check it (:522), so a reset or a short body is retried as before. An empty
body (a put's or delete's answer) has nothing to wait for and gets no
timer. The two sessions' differences: ours is the only one that connects;
`AWS_CA_BUNDLE` and `REQUESTS_CA_BUNDLE` are read, a `ca_bundle` or
`tcp_keepalive` in a shared config file is not (the Lambda has none).

**The addresses: not bounded, stated.** Read again for this (urllib3 2.8.0
util/connection.py:60-81): the walk over `getaddrinfo`'s answers gives each
address the whole connect timeout, and botocore builds
`Timeout(connect=, read=)` and nothing else (httpsession.py:319, :478), with
no option for a total over the walk; urllib3's own `Timeout(total=)` would
not help either, since it caps each connect, not their sum. Bounding it
would mean replacing botocore's connection classes, which is not a
supported seam. So the gate is sized for one address timing out and the
rest is said, not hidden: `ADDRESSES_SEEN` holds the counts looked up on
2026-12-26 and `overrun_s(service)` what the last call of a run can outlast
the Lambda by when every address of that service swallows the connection:
4 s for S3 (32 - 28), 8 s for CloudWatch, 20 s for Secrets Manager (asked
once, at a run's start, never in an ending). Gating at those sums instead
would refuse a healthy ending that starts from `MIN_FINISH_S` (30 s) after
a request used its whole timeout, a far commoner day than a region none of
whose addresses answer; raising `MIN_FINISH_S` past them moves every
reserve and is the follow-up.

**Outside the Lambda** (`operator_client`): the operator's command line
tools that read S3 from a laptop (`verify_copy.py`, `cmip6_delta.py`'s
anonymous source bucket) have no deadline and a slower path to the region,
so they keep botocore's own defaults, written out (60 s, 60 s, 3 attempts,
standard) so an upgrade can't move them unseen, and may override them
(`cmip6_delta.py`: unsigned, 10 retries, adaptive).

boto3 is imported inside the functions: the modules that call them are
imported by fixture-mode runs and tests that never reach AWS.
"""

from __future__ import annotations

import contextlib
import contextvars
import logging
import os
import socket
import threading
import time
from typing import Callable

import polite

log = logging.getLogger("ingest")

#: The Lambda's clients (module docstring). Seconds.
#: The socket's timeout while connecting (each address its own), through the TLS handshake and while sending.
CONNECT_TIMEOUT_S = 2.0
#: The longest silence before the response, and between its socket reads.
READ_TIMEOUT_S = 6.0
#: The call and one retry.
TOTAL_ATTEMPTS = 2
#: The most botocore's standard mode pauses before the one retry: under 1 s of backoff, plus up to 5 s for an x-amz-retry-after.
RETRY_PAUSE_MAX_S = 6.0
#: botocore's wait for `100 Continue` before it sends a file body to S3 anyway (awsrequest.py, a literal there).
EXPECT_CONTINUE_WAIT_S = 1.0
#: How many addresses WORST_CALL_S assumes time out while connecting, in each attempt. An assumption: nothing enforces it.
ADDRESSES_ASSUMED = 1


def worst_attempt_s(addresses: int = ADDRESSES_ASSUMED) -> float:
    """The longest one attempt can take with `addresses` of the endpoint's
    addresses timing out on connect and every later phase running to its
    timeout: the connects, the TLS handshake, the wait for 100 Continue and
    the silence before the response (module docstring, the sum)."""
    return addresses * CONNECT_TIMEOUT_S + CONNECT_TIMEOUT_S + EXPECT_CONTINUE_WAIT_S + READ_TIMEOUT_S


def worst_call_s(addresses: int = ADDRESSES_ASSUMED) -> float:
    """The longest one call can take: every attempt at `worst_attempt_s` and
    the longest pause before each retry. A body botocore reads inside the
    call is cut at this (_Sender). Not counted: the name lookup, a send that
    blocks, headers that trickle (module docstring)."""
    return TOTAL_ATTEMPTS * worst_attempt_s(addresses) + (TOTAL_ATTEMPTS - 1) * RETRY_PAUSE_MAX_S


#: One call's worst case with ADDRESSES_ASSUMED addresses timing out: 28 s, inside polite.MIN_FINISH_S.
WORST_CALL_S = worst_call_s()

#: No call starts, inside `invocation`, with less than this of the Lambda's time left: one call's worst case.
GATE_S = WORST_CALL_S
#: The addresses each service's af-south-1 name had on 2026-12-26 (a laptop's lookup; the Lambda's resolver may differ). Not enforced.
ADDRESSES_SEEN = {"s3": 2, "cloudwatch": 3, "secretsmanager": 6}
#: How long one `read` of a get_object body may take before its socket is shut down.
BODY_S = 30.0


def overrun_s(service: str) -> float:
    """How far past the Lambda's end the last gated call to `service` can run
    when every address in ADDRESSES_SEEN times out on connect in both
    attempts: the part of the worst case the gate does not hold back."""
    return worst_call_s(ADDRESSES_SEEN[service]) - GATE_S


class NotCalled(polite.RetryLater):
    """An AWS call was not made: under GATE_S of the invocation was left."""


class BodyTooSlow(polite.RetryLater):
    """A response's body was still arriving at its deadline: a get_object
    body's own (BoundedBody), or the call's (_Sender). Or it was lost part way
    with too little of the call's time left for another attempt."""


#: The invocation being run: a callable giving its seconds left, or None outside one.
_INVOCATION: contextvars.ContextVar[Callable[[], float] | None] = contextvars.ContextVar("awsclient_invocation", default=None)


@contextlib.contextmanager
def invocation(context):
    """The block runs one Lambda invocation: every gated client's calls are
    refused (NotCalled) once under GATE_S of `context`'s time is left. No
    context (a command line run): no gate."""
    token = _INVOCATION.set(None if context is None else (lambda: context.get_remaining_time_in_millis() / 1000.0))
    try:
        yield
    finally:
        _INVOCATION.reset(token)


def time_left() -> float | None:
    """The invocation's seconds left; None outside one."""
    remaining = _INVOCATION.get()
    return None if remaining is None else remaining()


def fits() -> bool:
    """Whether one more AWS call may start: no invocation, or GATE_S of it left."""
    left = time_left()
    return left is None or left >= GATE_S


def gate(what: str) -> None:
    """Raise NotCalled unless one more call fits (`what` names it in the message)."""
    left = time_left()
    if left is not None and left < GATE_S:
        raise NotCalled(f"{what} was not called: {left:.0f} s of this invocation is left, under the {GATE_S:.0f} s one AWS call can take")


def _socket_of(raw):
    """The socket a urllib3 response is read from, where botocore's own
    set_socket_timeout finds it (compat.py:70); None once the response has
    let go of it (the body is all in)."""
    try:
        return raw._fp.fp.raw._sock
    except AttributeError:
        return None


def _read_by(seconds: float, read: Callable[[], bytes], raw, closes, what: str) -> bytes:
    """`read()`, which reads the urllib3 response `raw`, with its socket shut
    down if it is still going after `seconds` (module docstring, "A body has a
    deadline"): then BodyTooSlow, whatever the read made of the cut, and
    `closes` closed."""
    lock = threading.Lock()
    done = was_cut = False
    # The connection the body arrives on, held from before the read: urllib3's response drops its own reference when it releases it.
    connection = getattr(raw, "_connection", None)

    def cut():
        nonlocal was_cut
        with lock:
            if done:
                return
            was_cut = True
            sock = _socket_of(raw)
            if sock is None:
                log.info("%s: its socket was gone at the deadline, so the body is in", what)
                return
            try:
                # A deadline, not a timeout: the read in flight ends now, however fast the pieces were coming.
                sock.shutdown(socket.SHUT_RDWR)
            except OSError as e:
                log.info("%s: its socket was already down at the deadline (%s)", what, e)

    def too_slow() -> BodyTooSlow:
        """Close the cut connection (so the pool opens a new one, never reuses this) and name what happened."""
        for closing in (closes, connection):
            try:
                if closing is not None:
                    closing.close()
            except Exception as e:  # the cut is what is reported; a close that fails leaves a socket already shut down
                log.info("%s: closing its cut connection: %s", what, e)
        return BodyTooSlow(f"{what} was still arriving {seconds:.0f} s into its read; the connection was cut")

    timer = threading.Timer(seconds, cut)
    timer.daemon = True
    timer.start()
    try:
        data = read()
    except Exception as e:
        with lock:
            done = True
        if was_cut:
            raise too_slow() from e
        raise
    finally:
        with lock:
            done = True
        timer.cancel()
    if was_cut:
        # The deadline passed mid-read and the socket is shut, whatever the read made of it: never a partial body as a whole one.
        raise too_slow()
    return data


class BoundedBody:
    """A get_object body whose `read` has a deadline (module docstring, "A
    body has a deadline"). Everything else is the body's own."""

    def __init__(self, body, what: str = "the body"):
        self._body, self._what = body, what
        #: Whether a read's deadline passed and its socket was cut (tests read it).
        self.cut = False

    def __getattr__(self, name):
        return getattr(self._body, name)

    def _seconds(self) -> float:
        left = time_left()
        return BODY_S if left is None else max(0.0, min(BODY_S, left - READ_TIMEOUT_S))

    def read(self, amt=None):
        read = self._body.read if amt is None else lambda: self._body.read(amt)
        try:
            return _read_by(self._seconds(), read, getattr(self._body, "_raw_stream", None), self._body, self._what)
        except BodyTooSlow:
            self.cut = True
            raise


class _Call:
    """The call being made: when it must have its whole answer (on
    `_monotonic`'s clock), and whether an attempt of it already lost its body."""

    def __init__(self, ends: float):
        self.ends = ends
        self.body_failed = False


#: The call being made; None outside a gated client's call.
_CALL: contextvars.ContextVar[_Call | None] = contextvars.ContextVar("awsclient_call", default=None)
#: The clock of a call's deadline (a test moves its own).
_monotonic = time.monotonic


@contextlib.contextmanager
def _one_call():
    """The block is one call (or one page): WORST_CALL_S from now for all of it."""
    token = _CALL.set(_Call(_monotonic() + WORST_CALL_S))
    try:
        yield
    finally:
        _CALL.reset(token)


class _Sender:
    """The `before-send` handler that sends a client's requests, so that the
    bodies botocore would read inside the call are read against the call's
    deadline (module docstring, "So does every body botocore reads itself").
    A streamed body (get_object's) is handed on unread, for BoundedBody."""

    def __init__(self, client):
        from botocore.httpsession import URLLib3Session
        from botocore.utils import get_environ_proxies

        config = client.meta.config
        options = [(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)]
        if config.tcp_keepalive:
            options.append((socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1))
        self.session = URLLib3Session(
            verify=os.environ.get("AWS_CA_BUNDLE") or os.environ.get("REQUESTS_CA_BUNDLE") or True,
            proxies=get_environ_proxies(client.meta.endpoint_url) if config.proxies is None else config.proxies,
            timeout=(config.connect_timeout, config.read_timeout),
            max_pool_connections=config.max_pool_connections,
            socket_options=options,
            client_cert=config.client_cert,
            proxies_config=config.proxies_config,
        )

    def __call__(self, request, event_name: str = "the call", **_):
        from botocore.awsrequest import AWSPreparedRequest

        what = f"{event_name.removeprefix('before-send.')}'s answer"
        call = _CALL.get()
        if call is not None and call.body_failed and call.ends - _monotonic() < worst_attempt_s():
            # The time the lost body took is not in WORST_CALL_S's sum: another attempt could end past the gate's 28 s.
            raise BodyTooSlow(f"{what} was lost part way with {max(0.0, call.ends - _monotonic()):.0f} s of the call's {WORST_CALL_S:.0f} s left, under the {worst_attempt_s():.0f} s another attempt can take")
        unread = AWSPreparedRequest(request.method, request.url, request.headers, request.body, True, request.context)
        response = self.session.send(unread)
        if request.stream_output and response.status_code < 300:
            return response
        raw = response.raw
        raw.enforce_content_length = not request.stream_output  # what `send` asks of urllib3 when it reads the body itself
        if raw.length_remaining != 0:
            seconds = WORST_CALL_S if call is None else max(0.0, call.ends - _monotonic())
            try:
                # `content` keeps what it read: botocore's own look at it finds the body in memory.
                _read_by(seconds, lambda: self._content(request, response), raw, raw, what)
            except Exception:
                if call is not None:
                    call.body_failed = True
                raise
        return response

    @staticmethod
    def _content(request, response) -> bytes:
        """The body, a failed read under the names URLLib3Session.send gives it, which are the ones botocore retries."""
        from botocore import exceptions
        from urllib3.exceptions import ProtocolError, ReadTimeoutError, SSLError

        try:
            return response.content
        except SSLError as e:
            raise exceptions.SSLError(endpoint_url=request.url, error=e) from e
        except ReadTimeoutError as e:
            raise exceptions.ReadTimeoutError(endpoint_url=request.url, error=e) from e
        except ProtocolError as e:
            raise exceptions.ConnectionClosedError(error=e, request=request, endpoint_url=request.url) from e
        except Exception as e:
            raise exceptions.HTTPClientError(error=e) from e


class _GatedPaginator:
    def __init__(self, inner, what: str):
        self._inner, self._what = inner, what

    def paginate(self, **kwargs):
        pages = iter(self._inner.paginate(**kwargs))
        while True:
            gate(self._what)  # each page is a call
            try:
                with _one_call():
                    page = next(pages)
            except StopIteration:
                return
            yield page


class Gated:
    """A boto3 client (or a test's stand-in) whose every call goes through
    `gate` first, whose paginators gate each page, and whose get_object
    bodies come back in a BoundedBody. Attributes that are not calls
    (`exceptions`, `meta`) are the client's own."""

    def __init__(self, inner, service: str):
        self._inner, self._service = inner, service

    def __getattr__(self, name):
        attr = getattr(self._inner, name)
        if name.startswith("_") or isinstance(attr, type) or not callable(attr):
            return attr
        what = f"{self._service} {name}"
        if name == "get_paginator":
            return lambda *a, **k: _GatedPaginator(attr(*a, **k), f"{self._service} {a[0] if a else name}")

        def call(*args, **kwargs):
            gate(what)
            with _one_call():
                out = attr(*args, **kwargs)
            if isinstance(out, dict) and hasattr(out.get("Body"), "set_socket_timeout"):
                out["Body"] = BoundedBody(out["Body"], f"{what}'s body")
            return out

        return call


def gated(client, service: str):
    """`client` behind the invocation's gate (once: a gated client is returned as it is)."""
    return client if isinstance(client, Gated) else Gated(client, service)


#: The command line tools' clients: botocore 1.44's defaults, written out.
OPERATOR_CONNECT_TIMEOUT_S = 60.0
OPERATOR_READ_TIMEOUT_S = 60.0
OPERATOR_TOTAL_ATTEMPTS = 3


def _build(service: str, base: dict, region_name: str | None, endpoint_url: str | None, overrides: dict):
    import boto3
    from botocore.config import Config

    return boto3.client(service, region_name=region_name, endpoint_url=endpoint_url, config=Config(**{**base, **overrides}))


def client(service: str, *, region_name: str | None = None, endpoint_url: str | None = None, **overrides):
    """A boto3 client for `service` with the Lambda's time bound, its answers
    read against the call's deadline (_Sender), behind the invocation's gate
    (module docstring). `overrides`: other `botocore.config.Config` options; one
    that names a timeout or `retries` replaces ours whole, so the caller
    then owns the arithmetic (none does today)."""
    base = {"connect_timeout": CONNECT_TIMEOUT_S, "read_timeout": READ_TIMEOUT_S, "retries": {"total_max_attempts": TOTAL_ATTEMPTS, "mode": "standard"}}
    built = _build(service, base, region_name, endpoint_url, overrides)
    built.meta.events.register("before-send", _Sender(built))
    return gated(built, service)


def operator_client(service: str, *, region_name: str | None = None, endpoint_url: str | None = None, **overrides):
    """A boto3 client for a command line tool the operator runs outside the
    Lambda: botocore's default timeouts and attempts, written out;
    `overrides` as for `client`."""
    base = {"connect_timeout": OPERATOR_CONNECT_TIMEOUT_S, "read_timeout": OPERATOR_READ_TIMEOUT_S, "retries": {"total_max_attempts": OPERATOR_TOTAL_ATTEMPTS, "mode": "standard"}}
    return _build(service, base, region_name, endpoint_url, overrides)
