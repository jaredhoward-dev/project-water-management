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

- `connect_timeout` 3 s (`CONNECT_TIMEOUT_S`). The endpoints are in the
  Lambda's own region and connect in milliseconds; 3 s still lets one lost
  SYN be sent again (after 1 s) and answered.
- `read_timeout` 8 s (`READ_TIMEOUT_S`): the longest silence allowed on an
  open connection, per socket read. The calls are small (JSON state and
  lease objects, one metric, one secret, a listing page) or S3 bodies of a
  few MiB that arrive as a stream of reads; S3 and CloudWatch answer these
  in well under a second, so eight is a fault, not a slow day.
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

So one call ends, answered or raised, within `WORST_CALL_S` =
2 x (3 + 8) + 6 = 28 s, inside `polite.MIN_FINISH_S` (30 s): the largest
single piece of the time every reserve holds back beyond its request
timeout. test_awsclient.py holds the arithmetic to that, reads the numbers
back off a built client, and counts the attempts a silent loopback endpoint
sees.

**What that does not bound.** It is one call, not a job's ending: a run
makes several (the state, the lease, the metric), each with the bound to
itself, and the jobs' reserves are sized for their work, not proved against
a region where every call hangs. The timeouts are per socket operation, as
polite.py's were before its attempt deadline: a response body that trickles
in under 8 s a read is not cut, a paginator is one call a page, and the name
lookup has the resolver's own timeout. No call is gated on the invocation's
time left the way `polite.PoliteClient` and `cdsjob.LiveCds._call` gate
theirs.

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
CONNECT_TIMEOUT_S = 3.0
READ_TIMEOUT_S = 8.0
#: The call and one retry.
TOTAL_ATTEMPTS = 2
#: The most botocore's standard mode pauses before the one retry: under 1 s of backoff, plus up to 5 s for an x-amz-retry-after.
RETRY_PAUSE_MAX_S = 6.0
#: The longest one call can take with every socket operation running to its timeout.
WORST_CALL_S = TOTAL_ATTEMPTS * (CONNECT_TIMEOUT_S + READ_TIMEOUT_S) + (TOTAL_ATTEMPTS - 1) * RETRY_PAUSE_MAX_S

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
