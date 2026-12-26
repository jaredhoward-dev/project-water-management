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

- More addresses timing out than `ADDRESSES_ASSUMED` (above).
- The name lookup: `getaddrinfo` runs before any socket exists, with the
  resolver's own timeouts and no part in these numbers.
- Sending: each socket send has the connect timeout to itself, so a peer
  that takes a large body in dribbles is not cut, and one that stops
  reading for 2 s mid-body fails the attempt (the cost of the lower connect
  timeout: see ingest/README.md).
- The response after its first byte: the read timeout is per socket read,
  as polite.py's were before its attempt deadline, so a body that trickles
  in under 6 s a read is not cut; a paginator is one call a page.
- A job's ending. It is one call, not a run: a run makes several (the
  state, the lease, the metric), each with the bound to itself, and the
  jobs' reserves are sized for their work, not proved against a region
  where every call hangs. No call is gated on the invocation's time left
  the way `polite.PoliteClient` and `cdsjob.LiveCds._call` gate theirs.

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
    the longest pause before each retry. Not counted: the name lookup, a
    send that blocks, a response that trickles (module docstring)."""
    return TOTAL_ATTEMPTS * worst_attempt_s(addresses) + (TOTAL_ATTEMPTS - 1) * RETRY_PAUSE_MAX_S


#: One call's worst case with ADDRESSES_ASSUMED addresses timing out: 28 s, inside polite.MIN_FINISH_S.
WORST_CALL_S = worst_call_s()

#: The command line tools' clients: botocore 1.44's defaults, written out.
OPERATOR_CONNECT_TIMEOUT_S = 60.0
OPERATOR_READ_TIMEOUT_S = 60.0
OPERATOR_TOTAL_ATTEMPTS = 3


def _build(service: str, base: dict, region_name: str | None, endpoint_url: str | None, overrides: dict):
    import boto3
    from botocore.config import Config

    return boto3.client(service, region_name=region_name, endpoint_url=endpoint_url, config=Config(**{**base, **overrides}))


def client(service: str, *, region_name: str | None = None, endpoint_url: str | None = None, **overrides):
    """A boto3 client for `service` with the Lambda's time bound (module
    docstring). `overrides`: other `botocore.config.Config` options; one
    that names a timeout or `retries` replaces ours whole, so the caller
    then owns the arithmetic (none does today)."""
    base = {"connect_timeout": CONNECT_TIMEOUT_S, "read_timeout": READ_TIMEOUT_S, "retries": {"total_max_attempts": TOTAL_ATTEMPTS, "mode": "standard"}}
    return _build(service, base, region_name, endpoint_url, overrides)


def operator_client(service: str, *, region_name: str | None = None, endpoint_url: str | None = None, **overrides):
    """A boto3 client for a command line tool the operator runs outside the
    Lambda: botocore's default timeouts and attempts, written out;
    `overrides` as for `client`."""
    base = {"connect_timeout": OPERATOR_CONNECT_TIMEOUT_S, "read_timeout": OPERATOR_READ_TIMEOUT_S, "retries": {"total_max_attempts": OPERATOR_TOTAL_ATTEMPTS, "mode": "standard"}}
    return _build(service, base, region_name, endpoint_url, overrides)
