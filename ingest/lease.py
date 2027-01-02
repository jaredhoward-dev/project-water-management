"""One writer per product at a time (issue #604 R2-A).

A finals chunk holds a whole year (D2: chunk (1, 366, 20, 20)), and a write
stages the year's chunks, changes some days and uploads them back
(zarrstore.S3Mirror.stage). Two runs writing two months of the same year at
once would each upload the year's chunks with only their own month changed,
and the later upload would silently put the other month's old values back,
under a manifest that says the new ones are held. A conditional put on the
manifest alone (If-Match) would come too late: the chunks are already up by
then. So each run takes a **lease** on its product before it reads anything:

- S3: `ingest-state/<product>/lease.json`, created with `If-None-Match: *`
  (S3 conditional writes), holding an owner token and an expiry. A lease
  past its expiry (a run that died without releasing it) is taken over with
  `If-Match` on its ETag, so two runs can't both take it over.
- A local copy (dev, tests): the same file created with O_EXCL.

The expiry is 20 minutes, longer than Lambda's 15-minute maximum, so a
running Lambda's lease never expires under it. A run that finds the lease
held raises `MirrorBusy`: the daily monthly run then ends quietly (the
backfill holding it is doing the same work), and a backfill invocation fails
with that error name so the Step Functions map can wait and retry it.

A run with too little of its invocation left for the release's two calls
(awsclient.py, the gate: under one AWS call's worst case) does not make them:
it logs a warning and leaves the lease to that expiry, as a killed run does.

**The CHC request slot** (`hold_host`): CHC asked (2026-10-27) for one file at
a time and about 1 request a second **in total across all our Lambdas**. This
job and the Node fetcher Lambda (backend/src/feeds/hostSlot.ts) both ask CHC,
so before either asks anything it takes one shared lease,
`ingest-state/hosts/chc/lease.json`, by the same conditional writes as a
product's. Its expiry is the holder's own hard deadline (the Lambda's time
left) plus HOST_SLOT_MARGIN_S, so a run killed by its timeout frees the slot
a minute later, and no renewal is needed: a Lambda can't run past its
deadline. Busy raises `HostBusy` (a MirrorBusy): a backfill month fails with
that name, which the state machine's own retrier waits out
(infra/ingest_backfill.tf), and the daily rnl/sat run waits for it instead
(`hold_host_waiting`, below). The body
the Node side writes and reads is the same JSON: {"owner", "expires"
(epoch seconds), "holder"}.

**A backfill keeps the slot for its whole run** (`hold_host_for_backfill`,
issue #618 step 4). A backfill execution asks CHC one month per invocation,
with at least a minute's pause between them, and the fetcher's per-feed
crawl (~10-minute fetches back to back) would take the slot in every pause:
a month retrying HostBusy every 2 minutes rarely won it. So every month of
one execution takes the slot as owner `backfill:<execution id>` (holder
`ingest:backfill:<execution name>`), recognises the slot as its own when an
earlier month of the same execution left it, and on its way out keeps it
through the pause (expiry: now + the pause + BACKFILL_HOLD_MARGIN_S) instead
of releasing it. The state machine's last step, reached on success and on
failure alike, releases it (`release_backfill_hold`, the handler's
`{"mode": "release_hold"}` event); an execution stopped by hand, or a month
that dies, leaves a hold that expires on its own within the margin. While it
holds the slot the fetcher's fetches defer and re-queue themselves, and the
daily rnl/sat runs end quietly without waiting (a backfill keeps the slot
for hours).

**An operator's run keeps the slot by renewing it** (`hold_host_renewed`):
`verify_copy.py`'s CHC check (~600 range requests at one a second, ~10
minutes, longer when CHC asks for a Retry-After) runs on a workstation with
no deadline, so an expiry fixed at the start would either lapse mid-check or
lock the fetcher out for long after a killed run. Instead the slot is taken
with a short expiry (OPERATOR_HOLD_S) that a background thread moves forward
every OPERATOR_RENEW_S while the block runs. Leaving the block, Ctrl+C
included, stops the thread and releases the slot; a run killed outright
stops renewing, so the slot expires within OPERATOR_HOLD_S. Busy, it
reserves the next turn as a backfill does and retries every
OPERATOR_RETRY_S for up to `wait_s`, then raises HostBusy naming the holder.

**The reservation** (`ingest-state/hosts/<host>/reserved.json`, the same
JSON): the first month of an execution still has to win the slot from a
running crawl. A backfill month that finds the slot held by someone else
reserves the next turn for RESERVATION_S (each retry renews it), and any
other taker (this module's, and the Node side's) that takes a free slot while
someone else's reservation is live lets it go again at once and answers busy.
The backfill deletes its reservation once it holds the slot. The fetcher's
scheduled passes (backend/src/feeds/hostSlot.ts takeHostSlotWaiting) write
the same reservation, by the same rules, while they wait.

**A daily run waits for its turn** (`hold_host_waiting`): the daily rnl and
sat runs have no retry but tomorrow's, and per-feed CHIRPS fetches hold the
slot 9-12 minutes each, back to back (2026-10-29: both runs found it held
and copied nothing). So a daily run that finds the slot held reserves the
next turn, by the same rules, and looks again every HOST_SLOT_POLL_S until
only its own work time is left (lambda_handler.DAILY_RUN_WORK_S): long
enough to outlast one fetch, and its reservation keeps the next fetch from
taking the freed slot first. It doesn't wait out a backfill execution's
hold. A reservation
only ever makes others wait a turn; it is advisory (the Node side ignores one
it can't read), and the slot itself is what keeps CHC to one process.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import os
import re
import secrets
import threading
import time
import uuid
from typing import Callable

import awsclient
import zarrstore

log = logging.getLogger("ingest")

LEASE_SECONDS = 20 * 60
# The CHC slot's expiry past its holder's deadline; with no deadline (a local
# run, a test) the holder is given Lambda's longest run, 15 minutes.
HOST_SLOT_MARGIN_S = 60
HOST_SLOT_DEFAULT_S = 15 * 60
HOSTS = ("chc",)
# A backfill's hold past the pause between its months: the state machine's
# transitions, a cold start and its Lambda service-error retries fit in it, so
# the next month of the same execution finds the hold still its own.
BACKFILL_HOLD_MARGIN_S = 5 * 60
# A waiting backfill's reservation of the next turn: longer than the state
# machine's HostBusy retry interval (120 s, infra/ingest_backfill.tf), so each
# retry renews it before it lapses.
RESERVATION_S = 5 * 60
# An operator's run (hold_host_renewed): the slot's expiry ahead of now, how
# often it is moved forward (several renewals fit in one expiry, so a slow S3
# call or two doesn't lose it), and how often a busy slot is tried again.
OPERATOR_HOLD_S = 5 * 60
OPERATOR_RENEW_S = 60
OPERATOR_RETRY_S = 30
# A daily run waiting for the slot (hold_host_waiting): how often it looks,
# and renews its reservation. A per-feed fetch that finds the freed slot
# reserved gives it back and asks again two minutes later
# (backend/src/feeds/hostSlot.ts HOST_BUSY_RETRY_SECONDS), so a look every
# 15 s takes the turn well before that, as the fetcher's own scheduled passes
# do (hostSlot.ts HOST_SLOT_POLL_MS).
HOST_SLOT_POLL_S = 15
# A Step Functions execution ARN (or a plain id locally); its last part is the execution's name.
_EXECUTION = re.compile(r"^[A-Za-z0-9:_./-]{1,256}$")


class MirrorBusy(Exception):
    """Another run holds this product's lease."""


class HostBusy(MirrorBusy):
    """Another process (this job or the fetcher Lambda) holds a source host's request slot."""


def lease_key(product: str) -> str:
    return f"ingest-state/{product}/lease.json"


def host_slot_key(host: str) -> str:
    if host not in HOSTS:
        raise ValueError(f"no request slot for host {host!r}")
    return f"ingest-state/hosts/{host}/lease.json"


def host_reservation_key(host: str) -> str:
    """The next turn at `host`'s slot, reserved by a waiting backfill (backend/src/feeds/hostSlot.ts reads the same key)."""
    if host not in HOSTS:
        raise ValueError(f"no request slot for host {host!r}")
    return f"ingest-state/hosts/{host}/reserved.json"


def valid_execution(execution) -> bool:
    return isinstance(execution, str) and bool(_EXECUTION.match(execution)) and bool(execution.rsplit(":", 1)[-1])


def backfill_owner(execution: str) -> str:
    """The slot's owner for every month of one backfill execution: the same across its invocations."""
    return f"backfill:{execution}"


def backfill_holder(execution: str) -> str:
    """The name the hold goes by (the fetcher's deferral log shows it): the execution's name, not its whole ARN."""
    return f"ingest:backfill:{execution.rsplit(':', 1)[-1]}"[:80]


def _body(owner: str, now: float, seconds: float = LEASE_SECONDS, holder: str | None = None) -> bytes:
    body = {"owner": owner, "expires": now + seconds}
    if holder:
        body["holder"] = holder
    return (json.dumps(body) + "\n").encode()


def _error_code(e: Exception) -> str | None:
    return getattr(e, "response", {}).get("Error", {}).get("Code")


_CONFLICT = {"PreconditionFailed", "ConditionalRequestConflict"}


# --- One small JSON object, by conditional writes ------------------------------
# S3: If-None-Match: * to create, If-Match on the ETag to replace. A local copy
# (dev, tests): the content's hash as its ETag. Every write lands whole: the
# body goes to a temporary file first, then a hard link creates the object
# (fails if it exists) or a rename replaces it, so a reader never sees an empty
# or half-written body (one would read as no holder and be taken over).
# Replacing is still read then rename, not a compare-and-swap, which locally
# means two dev processes at worst (backend/src/feeds/hostSlot.ts FileSlots
# says the same).


def _parse(data: bytes) -> dict:
    try:
        v = json.loads(data or b"{}")
    except ValueError:
        return {}  # a torn or foreign body is no holder: treated as expired
    return v if isinstance(v, dict) else {}


def _read(m: zarrstore.Mirror, rel: str) -> tuple[dict, str] | None:
    """The object and its ETag, or None when there is none."""
    if isinstance(m, zarrstore.S3Mirror):
        try:
            got = m.client.get_object(Bucket=m.bucket, Key=m._key(rel))
        except m.client.exceptions.NoSuchKey:
            return None
        return _parse(got["Body"].read()), got["ETag"]
    path = m.root / rel
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        return None
    return _parse(data), hashlib.md5(data).hexdigest()


def _put(m: zarrstore.Mirror, rel: str, body: bytes, if_match: str | None = None) -> bool:
    """Create the object (if_match None) or replace the one with that ETag; False when someone got there first."""
    if isinstance(m, zarrstore.S3Mirror):
        cond = {"IfNoneMatch": "*"} if if_match is None else {"IfMatch": if_match}
        try:
            m.client.put_object(Bucket=m.bucket, Key=m._key(rel), Body=body, ContentType="application/json", **cond)
            return True
        except Exception as e:
            if _error_code(e) in _CONFLICT:
                return False
            raise
    path = m.root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    if if_match is not None:
        got = _read(m, rel)
        if got is None or got[1] != if_match:
            return False
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp")
    fd = os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)  # owner only: nothing else on the machine reads it
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(body)
        if if_match is None:
            try:
                os.link(tmp, path)  # atomic create-if-absent, with the whole body
            except FileExistsError:
                return False
        else:
            os.replace(tmp, path)
            return True
    finally:
        tmp.unlink(missing_ok=True)
    return True


def _delete(m: zarrstore.Mirror, rel: str) -> None:
    if isinstance(m, zarrstore.S3Mirror):
        m.client.delete_object(Bucket=m.bucket, Key=m._key(rel))
    else:
        (m.root / rel).unlink(missing_ok=True)


def _check_backend(m: zarrstore.Mirror) -> None:
    if not isinstance(m, (zarrstore.S3Mirror, zarrstore.LocalMirror)):
        raise TypeError(f"no lease for {type(m).__name__}")


class _Lease:
    """One lease: its key, its name in messages, the error a held one raises, the body to write, and (a host slot) its reservation."""

    def __init__(self, rel_key: str, label: str, busy: type[MirrorBusy], seconds: float = LEASE_SECONDS, holder: str | None = None, reservation: str | None = None, reserve: bool = False):
        self.rel_key = rel_key
        self.label = label
        self.busy = busy
        self.seconds = seconds
        self.holder = holder
        # Where others' reservations are read from (a host slot), and whether this holder reserves the next turn when it has to wait (a backfill).
        self.reservation = reservation
        self.reserve = reserve

    def body(self, owner: str, now: float) -> bytes:
        return _body(owner, now, self.seconds, self.holder)


def _until(held: dict) -> str:
    e = held.get("expires", 0)
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(e if isinstance(e, (int, float)) else 0))


def _live(held: dict, now: float) -> bool:
    e = held.get("expires", 0)
    return isinstance(e, (int, float)) and e > now


def _reserve(m: zarrstore.Mirror, ls: _Lease, owner: str, now: float) -> bool:
    """Reserve the next turn (or renew our reservation); False when another waiter's is live."""
    body = _body(owner, now, RESERVATION_S, ls.holder)
    if _put(m, ls.reservation, body):
        return True
    got = _read(m, ls.reservation)
    if got is None:
        return _put(m, ls.reservation, body)
    held, etag = got
    if held.get("owner") == owner or not _live(held, now):
        return _put(m, ls.reservation, body, if_match=etag)
    return False


def _acquire(m: zarrstore.Mirror, ls: _Lease, owner: str, now: float) -> str:
    """Take the lease: "taken" (it was free), "took over" (expired) or "renewed" (already ours: a backfill's earlier month). Raises ls.busy."""
    how = "taken"
    if not _put(m, ls.rel_key, ls.body(owner, now)):
        got = _read(m, ls.rel_key)
        if got is None:
            # Released between our put and this read: try once more from the start.
            if not _put(m, ls.rel_key, ls.body(owner, now)):
                raise ls.busy(f"another run took the {ls.label}")
        else:
            held, etag = got
            ours = held.get("owner") == owner
            if not ours and _live(held, now):
                reserved = ls.reserve and _reserve(m, ls, owner, now)
                err = ls.busy(f"another run ({held.get('holder') or held.get('owner')}) holds the {ls.label} until {_until(held)}" + ("; reserved the next turn" if reserved else ""))
                err.held = held  # who holds it: a waiting daily run doesn't wait out a backfill's hold
                raise err
            if not _put(m, ls.rel_key, ls.body(owner, now), if_match=etag):
                raise ls.busy(f"another run took over the expired {ls.label} first")
            how = "renewed" if ours else "took over"
    if ls.reservation is None:
        return how
    got = _read(m, ls.reservation)
    if got is None:
        return how
    r = got[0]
    if r.get("owner") == owner:
        _delete(m, ls.reservation)  # our turn came: the reservation has done its work
    elif _live(r, now) and how != "renewed":
        # A waiting backfill reserved this turn: let the slot go again, and wait ours.
        _release(m, ls, owner)
        raise ls.busy(f"{r.get('holder') or r.get('owner')} reserved the {ls.label} until {_until(r)}")
    return how


def _release(m: zarrstore.Mirror, ls: _Lease, owner: str) -> bool:
    got = _read(m, ls.rel_key)
    # Ours unless it expired and was taken over, which a Lambda can't outlive.
    if got is None or got[0].get("owner") != owner:
        return False
    _delete(m, ls.rel_key)
    return True


def _renew(m: zarrstore.Mirror, ls: _Lease, owner: str, now: float) -> bool:
    """Move our lease's expiry to now + ls.seconds; False when it is no longer ours."""
    got = _read(m, ls.rel_key)
    if got is None or got[0].get("owner") != owner:
        return False
    return _put(m, ls.rel_key, ls.body(owner, now), if_match=got[1])


@contextlib.contextmanager
def _hold(mirror: zarrstore.Mirror, ls: _Lease, now: Callable[[], float]):
    _check_backend(mirror)
    owner = uuid.uuid4().hex
    _acquire(mirror, ls, owner, now())
    try:
        yield owner
    finally:
        try:
            _release(mirror, ls, owner)
        except (awsclient.NotCalled, awsclient.BodyTooSlow) as e:
            # Too little of the invocation left for the release's calls, or an
            # answer cut at its deadline (awsclient.py): the lease expires on
            # its own, as a killed run's does (or is gone already), and the
            # block's own error is not masked.
            log.warning("the %s was not released and is left to expire: %s", ls.label, e)


def hold(mirror: zarrstore.Mirror, product: str, now: Callable[[], float] = time.time):
    """Hold `product`'s lease for the block; raise MirrorBusy if another run has it."""
    return _hold(mirror, _Lease(lease_key(product), f"{product} lease", MirrorBusy), now)


def _host_seconds(remaining_s: float | None) -> float:
    return HOST_SLOT_DEFAULT_S if remaining_s is None else max(0.0, remaining_s)


def hold_host(mirror: zarrstore.Mirror, host: str, remaining_s: float | None, holder: str, now: Callable[[], float] = time.time):
    """Hold `host`'s request slot (shared with the fetcher Lambda) for the block; raise HostBusy if anyone has it or a waiting backfill reserved it.

    `remaining_s`: the holder's time left (the Lambda's), or None without a
    deadline; the slot expires that long plus HOST_SLOT_MARGIN_S from now."""
    seconds = _host_seconds(remaining_s) + HOST_SLOT_MARGIN_S
    return _hold(mirror, _Lease(host_slot_key(host), f"{host} request slot", HostBusy, seconds, holder, reservation=host_reservation_key(host)), now)


def _withdraw(m: zarrstore.Mirror, ls: _Lease, owner: str) -> None:
    """Delete our reservation, only ever our own."""
    got = _read(m, ls.reservation)
    if got is not None and got[0].get("owner") == owner:
        _delete(m, ls.reservation)


def _is_backfill_hold(held: dict | None) -> bool:
    return isinstance(held, dict) and str(held.get("owner") or "").startswith(backfill_owner(""))


@contextlib.contextmanager
def hold_host_waiting(
    mirror: zarrstore.Mirror,
    host: str,
    holder: str,
    remaining: Callable[[], float | None],
    keep_s: float,
    poll_s: float = HOST_SLOT_POLL_S,
    now: Callable[[], float] = time.time,
    sleep: Callable[[float], None] = time.sleep,
):
    """Hold `host`'s slot for a daily run, waiting for it (and reserving the next turn) while someone else has it.

    Each look takes the slot as hold_host does (expiry: the time left, from
    `remaining()`, plus HOST_SLOT_MARGIN_S; None, no deadline, counts down
    from HOST_SLOT_DEFAULT_S). Held by someone else, it reserves the next
    turn (or renews its own reservation; another waiter's live one is never
    overwritten, it just waits behind it) and looks again every `poll_s`, so
    the next per-feed fetch yields the freed slot to it. Its last look is
    when exactly `keep_s` is left for the run's own work (the pause before
    it is cut short to land there); held still, it stops waiting, as it
    does at once when the holder is a backfill execution, which keeps
    the slot for hours (hold_host_for_backfill): then it withdraws its
    reservation and raises HostBusy. Its reservation is withdrawn too once
    it holds the slot (_acquire), or on any other way out while waiting."""
    _check_backend(mirror)
    owner = uuid.uuid4().hex
    start = now()

    def left() -> float:
        r = remaining()
        return HOST_SLOT_DEFAULT_S - (now() - start) if r is None else r

    ls = _Lease(host_slot_key(host), f"{host} request slot", HostBusy, holder=holder[:80], reservation=host_reservation_key(host), reserve=True)
    waits = 0
    try:
        while True:
            ls.seconds = max(0.0, left()) + HOST_SLOT_MARGIN_S
            try:
                _acquire(mirror, ls, owner, now())
                break
            except HostBusy as e:
                if _is_backfill_hold(getattr(e, "held", None)):
                    raise  # the backfill keeps it for its whole run: waiting can't outlast it
                # The next look comes after `poll_s`, or sooner when that
                # would pass the last moment the run can still do its work:
                # the last look is at `keep_s` left, not up to a poll before.
                pause = min(poll_s, left() - keep_s)
                if pause <= 0:
                    raise HostBusy(f"{e}; gave up after waiting {now() - start:.0f} s") from None
                if waits == 0:
                    log.info("%s: %s; waiting for it", ls.holder, e)
                waits += 1
                sleep(pause)
    except BaseException:
        # Giving up: our reservation would make others wait for nothing.
        _withdraw(mirror, ls, owner)
        raise
    if waits:
        log.info("%s: took the %s after waiting %.0f s", ls.holder, ls.label, now() - start)
    try:
        yield owner
    finally:
        try:
            _release(mirror, ls, owner)
        except (awsclient.NotCalled, awsclient.BodyTooSlow) as e:
            # Too little of the invocation left for the release's calls, or an
            # answer cut at its deadline (awsclient.py): the lease expires on
            # its own, as a killed run's does (or is gone already), and the
            # block's own error is not masked.
            log.warning("the %s was not released and is left to expire: %s", ls.label, e)


@contextlib.contextmanager
def hold_host_for_backfill(mirror: zarrstore.Mirror, host: str, remaining_s: float | None, execution: str, pause_s: float, now: Callable[[], float] = time.time):
    """Hold `host`'s slot for one month of backfill execution `execution`, and keep it through the pause after.

    Taken (or renewed, when an earlier month of the same execution holds it)
    until this invocation's deadline plus the pause plus BACKFILL_HOLD_MARGIN_S;
    on the way out, success or failure, its expiry moves to now + the pause +
    the margin, so the next month finds it still its own. Held by anyone
    else: reserve the next turn and raise HostBusy. Released only by
    release_backfill_hold, at the end of the execution."""
    _check_backend(mirror)
    if not valid_execution(execution):
        raise ValueError(f"not an execution id: {execution!r}")
    owner, holder = backfill_owner(execution), backfill_holder(execution)
    keep = max(0.0, pause_s) + BACKFILL_HOLD_MARGIN_S
    ls = _Lease(host_slot_key(host), f"{host} request slot", HostBusy, _host_seconds(remaining_s) + keep, holder, reservation=host_reservation_key(host), reserve=True)
    t = now()
    how = _acquire(mirror, ls, owner, t)
    log.info("%s: %s the %s for the backfill, until %s", holder, how, ls.label, _until({"expires": t + ls.seconds}))
    try:
        yield owner
    finally:
        ls.seconds = keep
        t = now()
        try:
            if _renew(mirror, ls, owner, t):
                log.info("%s: kept the %s through the pause, until %s", holder, ls.label, _until({"expires": t + keep}))
            else:
                log.warning("%s: the %s is no longer ours (it expired and was taken over); the next month takes it again", holder, ls.label)
        except Exception:
            # It expires on its own; the next month takes it again.
            log.exception("%s: could not keep the %s through the pause", holder, ls.label)


def release_backfill_hold(mirror: zarrstore.Mirror, host: str, execution: str) -> bool:
    """End backfill execution `execution`'s hold on `host`'s slot, and its reservation, only ever its own. True when a hold was released."""
    _check_backend(mirror)
    if not valid_execution(execution):
        raise ValueError(f"not an execution id: {execution!r}")
    owner, holder = backfill_owner(execution), backfill_holder(execution)
    ls = _Lease(host_slot_key(host), f"{host} request slot", HostBusy, holder=holder, reservation=host_reservation_key(host))
    released = _release(mirror, ls, owner)
    got = _read(mirror, ls.reservation)
    if got is not None and got[0].get("owner") == owner:
        _delete(mirror, ls.reservation)
    if released:
        log.info("%s: released the %s at the end of the backfill", holder, ls.label)
    else:
        log.info("%s: no %s to release (it had expired and gone, or was another's)", holder, ls.label)
    return released


class RenewedHold:
    """An operator's hold on a host's slot (hold_host_renewed): `lost` names why it stopped being ours, else None."""

    def __init__(self, owner: str, holder: str, label: str):
        self.owner = owner
        self.holder = holder
        self.label = label
        self.lost: str | None = None


@contextlib.contextmanager
def hold_host_renewed(
    mirror: zarrstore.Mirror,
    host: str,
    holder: str,
    wait_s: float = 0.0,
    hold_s: float = OPERATOR_HOLD_S,
    renew_s: float = OPERATOR_RENEW_S,
    retry_s: float = OPERATOR_RETRY_S,
    now: Callable[[], float] = time.time,
    sleep: Callable[[float], None] = time.sleep,
    on_wait: Callable[[str], None] | None = None,
):
    """Hold `host`'s slot for an open-ended run on a workstation (no deadline), renewed while the block runs.

    Taken until now + hold_s, and a daemon thread moves the expiry to now +
    hold_s every renew_s. Busy (held, or a waiting backfill reserved the
    turn): reserve the next turn and try again every retry_s, calling
    on_wait with the reason, for up to wait_s; then raise HostBusy. The
    block's RenewedHold.lost is set if a renewal finds the slot no longer
    ours (it expired and was taken over), so the caller can stop asking.
    Released on the way out, whatever the cause (KeyboardInterrupt too)."""
    _check_backend(mirror)
    owner = uuid.uuid4().hex
    ls = _Lease(host_slot_key(host), f"{host} request slot", HostBusy, hold_s, holder[:80], reservation=host_reservation_key(host), reserve=True)
    deadline = now() + max(0.0, wait_s)
    try:
        while True:
            try:
                _acquire(mirror, ls, owner, now())
                break
            except HostBusy as e:
                if now() + retry_s > deadline:
                    raise
                if on_wait:
                    on_wait(f"{e}; trying again in {retry_s:.0f} s")
                sleep(retry_s)
    except BaseException:
        # Giving up (or Ctrl+C while waiting): our reservation would make others wait for nothing.
        _withdraw(mirror, ls, owner)
        raise
    hold = RenewedHold(owner, ls.holder, ls.label)
    log.info("%s: took the %s", ls.holder, ls.label)
    stop = threading.Event()

    def renew():
        while not stop.wait(renew_s):
            try:
                if not _renew(mirror, ls, owner, now()):
                    hold.lost = f"the {ls.label} is no longer ours (it expired and was taken over)"
                    return
            except Exception:
                # The expiry is several renewals ahead; the next one may get through.
                log.exception("%s: could not renew the %s", ls.holder, ls.label)

    t = threading.Thread(target=renew, name=f"{host}-slot-renew", daemon=True)
    t.start()
    try:
        yield hold
    finally:
        stop.set()
        t.join(timeout=renew_s)
        _release(mirror, ls, owner)
        log.info("%s: released the %s", ls.holder, ls.label)
