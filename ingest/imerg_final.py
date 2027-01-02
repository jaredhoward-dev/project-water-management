"""IMERG Final for the whole record (issue #1007, items 1 and 2): NASA's GPM
IMERG Final Run daily precipitation, `GPM_3IMERGDF`, into the copy's
`imerg_final` finals array at 0.1 deg, beside CHIRPS and IMERG Late.

IMERG Final is the gauge-adjusted run: GPCC's monthly gauge analysis goes
in, so it is published a month at a time about 3.5 months after the month
ends. Late (imerg.py, `imerg_late`) keeps covering the recent days; Final
replaces Late for each day Final holds. This job only keeps the copy: which
source a day's rain comes from is the engine's and the feeds' choice
(backend/src/feeds/fromMirror.ts, docs/model.md §2.4i).

**Source.** GES DISC, collection `GPM_3IMERGDF`: version 07 from 1998-01-01
to 2025-09-30, where the V07 record stops (its parent products moved to
V08), then version 08 once GES DISC publishes it ("fall 2026" at the
earliest; V08 Final reprocesses the record from 1998). One NetCDF-4 file a
day, `3B-DAY.MS.MRG.3IMERG.YYYYMMDD-S000000-E235959.V07B.nc4`, in the same
layout as Late's (`precipitation(time, lon, lat)`, mm/day), so the region
subset, the reader and its checks are imerg.py's. The granule names come
from CMR, never guessed; the values from OPeNDAP's DAP4 subset of region D1
(~0.2 MB a day instead of the ~26 MB global file).

**The copy** (grid.IMERG_FINAL, written by zarrstore.write_finals): the
**finals layout**, (year, doy, lat, lon) from 1998, chunk (1, 366, 20, 20),
shape (years, 366, 275, 310), `[0, 0]` the south-west cell centred at
-35.45, 10.05: the same cells as `imerg_late`, laid out like `era5l` so a
reader takes 28 years of one cell in 28 chunk reads, not 10,000.

**The manifest** (`imerg_final/manifest.json`; ingest/manifest.py and
backend/src/mirror/manifest.ts both check it): one `files` entry a day, its
URL the day's OPeNDAP granule URL, and **`version`** on every entry, `V07`
or `V08` (the granule's minor letter stays in the URL). The held days are
exactly the days a file names, each on its own: a day CMR never listed is a
gap, not held, and blocks nothing after it. `finalThrough` is the newest
held day; `prelimThrough` is always null.

**Which run a reader takes for a day** (the rule the manifests make
unambiguous; the engine's choice itself is a later item of #1007): IMERG
**Final** when `imerg_final` holds the day (a file names it), with that
file's `version`; otherwise **Late** when `imerg_late` holds it, with its
own `version`; otherwise no IMERG value. Never a mix within one day, and a
Final day is never overridden by a Late one.

**A run** (`{"product": "imerg_final", "mode": "update"}`; the backfill is
the same event, run again until it is caught up):

1. A refusal earlier this UTC day (`ingest-state/imerg_final/refused.json`,
   imerg.py's marker) ends the run before any request.
2. The product's lease (lease.py), so two runs never write one chunk.
3. Where to start: a re-walk's cursor (`ingest-state/imerg_final/walk.json`,
   written by an event's `from`), else the day after `finalThrough`, else
   1998-01-01. Nothing else: the manifest is the state.
4. One CMR search from there through yesterday, oldest first, `PAGE_SIZE`
   granules a page (versions 07 and 08; per day the newest version wins). A
   full page drops its newest day (its other version may be on the next
   page). A day held from the same granule URL costs no request; each other
   day is one OPeNDAP request, at most one a second, while the Lambda has
   `REQUEST_RESERVE_S` left and the run is under `maxDays`.
5. Days are buffered and written a calendar month at a time (one
   zarrstore.write_finals per month: a finals chunk holds a whole year, so
   writing day by day would rewrite each chunk 366 times), then the
   manifest is saved. A run that stops (out of time, `maxDays`, a refusal,
   an error) writes what it fetched first, so the next run never asks for
   it again.
6. Then the next page from the day after the last listed one, until a page
   comes back short (caught up: CMR lists nothing newer yet).

A new day is an addition. A held day whose granule changed (a reprocessing
letter, V08 replacing V07) is fetched again; values that differ bump the
revision once per month written, with one `changes` entry over the days
that changed.

**Batches.** A run copies about 300–450 days in its 15 minutes (one request
a second plus the subset's own time, and a month's write), so the backfill
of ~10,100 days is about 25–35 runs. Each continues from `finalThrough`.
infra/imerg_final.tf's backfill schedule (`imerg_final_backfill`) runs it
every 20 minutes outside the other jobs' slots until it is caught up; the
daily schedule then adds each month as Final publishes it.

**A re-walk** (`"from": "YYYY-MM-DD"`): when GES DISC reprocesses (a new
minor letter, or V08 Final's record from 1998), the operator sends one
event with `from`. The cursor is saved in `walk.json` after every page and
deleted when the walk is caught up. Days held from the same granule are
skipped with no request, so a re-walk costs one search per ~32 days plus
the days that changed.

**MirrorLagDays{Product=imerg_final}** on every exit once the event is valid
and the copy reachable: today minus `finalThrough`, or today minus the day
before 1998-01-01 when nothing is held. Final lags 3–5 months when healthy,
and while V08 Final is not out the lag grows past a year (V07 stops at
2025-09-30); infra/imerg_final.tf's alarm is opt-in for that reason.

**Credential**: imerg.py's (the same Earthdata secret, token or login,
earthdata.py), sent to the GES DISC hosts only, never on a redirect. Each
live run publishes `EarthdataTokenDaysLeft{Product=imerg_final}`.
Fixtures mode needs none: imerg_fixture.FakeEarthdata answers.
"""

from __future__ import annotations

import datetime as dt
import json
import logging
import os
import tempfile
import urllib.parse
from pathlib import Path

import numpy as np

import chcnetcdf
import chirps_final
import cloudwatch
import earthdata
import grid
import imerg
import lease
import manifest
import polite
import zarrstore

log = logging.getLogger("ingest")

PRODUCT = "imerg_final"
MODES = ("update",)
SHORT_NAME = "GPM_3IMERGDF"
COLLECTION = imerg.Collection(SHORT_NAME, "3B-DAY")
#: The first day of IMERG's record (V07 and V08 Final both start here).
RECORD_START = dt.date(1998, 1, 1)
#: The product's grid: imerg_late's 0.1 deg cells, finals layout from 1998 (grid.py, backend/src/mirror/grid.ts).
GRID = grid.for_product(PRODUCT)
#: Granules a CMR page asks for: 32 days or more even where a day lists both V07 and V08.
PAGE_SIZE = 64
#: Don't start a request with less than this left of the Lambda's time: one request that hangs for the client's whole
#: timeout (120 s), then 90 s for a month's write and the manifest (AFTER_DOWNLOAD_S: the month's buffer is flushed after
#: its last download; polite.py, "The time bound"; at 90 s alone a hung request outlived the invocation), every AWS call of which
#: must start with awsclient.GATE_S (28 s) left: 240 - 120 = 120 >= 28 + 90. Was 210 (120 + 90), which left the write to
#: start within 62 s of the download's end once the gate came.
REQUEST_RESERVE_S = 240.0
AFTER_DOWNLOAD_S = 90.0
#: The AWS calls that must follow a request started at the client's floor (polite.finish_s): a refusal's
#: marker (imerg.ask), ahead of the flush of what was fetched, which is AFTER_DOWNLOAD_S's: no download starts under the reserve.
CALLS_AFTER_REQUEST = 1
#: The most days one event may ask for (`maxDays`); a run without it is bounded by the Lambda's time alone.
MAX_DAYS_LIMIT = 20_000
#: Fixtures mode's fake lists Final V07 for these days only, so a local run is a minute, not a day (the gap before is
#: the gap logic at work: CMR lists nothing from 1998 until here).
FIXTURE_V07 = (dt.date(2025, 8, 1), dt.date(2025, 9, 30))

assert (GRID.rows, GRID.cols, GRID.step, GRID.origin) == (imerg.GRID.rows, imerg.GRID.cols, imerg.GRID.step, imerg.GRID.origin), "imerg_final reads with imerg.py's region subset"


class BadEvent(ValueError):
    pass


def walk_key() -> str:
    return f"ingest-state/{PRODUCT}/walk.json"


def array_key() -> str:
    return f"{PRODUCT}/zarr.json"


# --- the event ------------------------------------------------------------------


def validate_event(event, today: dt.date) -> dict:
    """{"product": "imerg_final", "mode": "update"} with an optional "from"
    (an ISO day from 1998-01-01 through yesterday: start a re-walk there) and
    "maxDays" (1–MAX_DAYS_LIMIT: copy at most that many days this run)."""
    if not isinstance(event, dict):
        raise BadEvent("the event must be a JSON object")
    extra = set(event) - {"product", "mode", "from", "maxDays"}
    if extra:
        raise BadEvent(f"unknown event keys: {sorted(extra)}")
    if event.get("product") != PRODUCT:
        raise BadEvent(f"product must be {PRODUCT!r}, got {event.get('product')!r}")
    if event.get("mode") not in MODES:
        raise BadEvent(f"mode must be one of {MODES}, got {event.get('mode')!r}")
    start = None
    if "from" in event:
        try:
            start = dt.date.fromisoformat(event["from"]) if isinstance(event["from"], str) and len(event["from"]) == 10 else None
        except ValueError:
            start = None
        if start is None or not RECORD_START <= start < today:
            raise BadEvent(f"from must be a day YYYY-MM-DD from {RECORD_START} through yesterday, got {event['from']!r}")
    max_days = event.get("maxDays")
    if max_days is not None and (not isinstance(max_days, int) or isinstance(max_days, bool) or not 1 <= max_days <= MAX_DAYS_LIMIT):
        raise BadEvent(f"maxDays must be a whole number from 1 to {MAX_DAYS_LIMIT}, got {max_days!r}")
    return {"product": PRODUCT, "mode": event["mode"], "from": start, "maxDays": max_days}


# --- the manifest ----------------------------------------------------------------


def new_manifest() -> dict:
    return manifest.new(PRODUCT)


def read_manifest(mirror: zarrstore.Mirror) -> dict | None:
    return manifest.read(mirror, PRODUCT)


def write_manifest(mirror: zarrstore.Mirror, m: dict) -> None:
    manifest.write(mirror, m)


def held_days(m: dict) -> dict[dt.date, dict]:
    """Each held day's file entry (manifest.validate has checked every URL names a Final day)."""
    return {dt.date.fromisoformat(manifest.imerg_final_file(f["url"])[0]): f for f in m["files"]}


def _refresh(m: dict) -> None:
    """files sorted by day; years; finalThrough = the newest held day (a gap before it is just not held)."""
    held = held_days(m)
    m["files"] = [held[d] for d in sorted(held)]
    m["prelimThrough"] = None
    if not held:
        m["years"] = {"first": None, "last": None}
        m["finalThrough"] = None
        return
    m["years"] = {"first": min(held).year, "last": max(held).year}
    m["finalThrough"] = max(held).isoformat()


def lag_days(m: dict | None, today: dt.date) -> int:
    """Today minus finalThrough; with nothing held, today minus the day before the record."""
    if m is None or m["finalThrough"] is None:
        return (today - (RECORD_START - dt.timedelta(days=1))).days
    return (today - dt.date.fromisoformat(m["finalThrough"])).days


# --- the re-walk cursor -----------------------------------------------------------


def read_walk(mirror: zarrstore.Mirror) -> dt.date | None:
    """A re-walk's next day, or None (a cursor that isn't one is ignored: the run continues after finalThrough)."""
    doc = mirror.read_json(walk_key())
    if not isinstance(doc, dict) or doc.get("v") != 1 or not isinstance(doc.get("next"), str):
        return None
    try:
        day = dt.date.fromisoformat(doc["next"])
    except ValueError:
        return None
    return day if day >= RECORD_START else None


def write_walk(mirror: zarrstore.Mirror, day: dt.date, at: str) -> None:
    mirror.write_json(walk_key(), {"v": 1, "next": day.isoformat(), "updatedAt": at})


def clear_walk(mirror: zarrstore.Mirror) -> None:
    lease._delete(mirror, walk_key())


# --- writing a month ---------------------------------------------------------------


def _runs(days: list[dt.date]) -> list[tuple[int, int]]:
    """[start, end) index ranges of consecutive days in a sorted list."""
    out, i = [], 0
    while i < len(days):
        j = i + 1
        while j < len(days) and days[j] == days[j - 1] + dt.timedelta(days=1):
            j += 1
        out.append((i, j))
        i = j
    return out


def flush(mirror: zarrstore.Mirror, m: dict, buffer: list[tuple[imerg.Granule, np.ndarray, polite.Response]], now) -> list[dict]:
    """Write the buffered days (all in one year) into `imerg_final` and record
    them in `m` and the manifest. One revision for the days whose values
    changed, with one `changes` entry over them. Returns each day's outcome."""
    if not buffer:
        return []
    buffer = sorted(buffer, key=lambda b: b[0].day)
    days = [g.day for g, _, _ in buffer]
    if len({d.year for d in days}) != 1 or len(set(days)) != len(days):
        raise ValueError("a flush holds distinct days of one year")
    held = held_days(m)
    shas = [manifest.values_sha256(v[None]) for _, v, _ in buffer]
    write = [i for i, (g, _, _) in enumerate(buffer) if g.day not in held or held[g.day]["valuesSha256"] != shas[i]]
    olds: dict[int, np.ndarray | None] = {}
    if write:
        wdays = [days[i] for i in write]
        with mirror.stage(zarrstore.finals_year_prefixes(PRODUCT, wdays[0], 1)) as root:
            for a, b in _runs(wdays):
                idx = write[a:b]
                old = zarrstore.read_finals(root, PRODUCT, wdays[a], b - a)
                for k, i in enumerate(idx):
                    olds[i] = None if old is None else old[k]
                zarrstore.write_finals(root, PRODUCT, wdays[a], np.stack([buffer[i][1] for i in idx]))
    changed = [i for i in write if days[i] in held]
    if changed:
        m["revision"] += 1
        cells, max_abs = 0, 0.0
        for i in changed:
            old, prev = olds.get(i), held[days[i]]
            if old is not None and manifest.values_sha256(old[None]) == prev["valuesSha256"]:
                c, d = chirps_final._diff(old[None], buffer[i][1][None])
            else:
                # The copy didn't hold the previous values (a run died between chunks and manifest):
                # claim every cell and the widest plausible difference, never 0 (chirps_final.ingest_file).
                c, d = GRID.rows * GRID.cols, chcnetcdf.PLAUSIBLE_MAX_MM - chcnetcdf.PLAUSIBLE_MIN_MM
            cells, max_abs = cells + c, max(max_abs, d)
        m["changes"].append({"revision": m["revision"], "days": [days[changed[0]].isoformat(), days[changed[-1]].isoformat()], "cellsChanged": cells, "maxAbsDiff": max_abs})
    out = []
    replaced = set(days)
    m["files"] = [f for d, f in held.items() if d not in replaced]
    for i, (g, _, r) in enumerate(buffer):
        prev = held.get(g.day)
        outcome = "added" if prev is None else ("changed" if i in changed else "unchanged")
        rev = m["revision"] if (prev is None or i in changed) else prev["revision"]
        m["files"].append({"url": g.url, "etag": r.etag, "lastModified": r.last_modified, "size": r.size, "valuesSha256": shas[i], "revision": rev, "fetchedAt": now(), "version": g.version})
        out.append({"day": g.day.isoformat(), "version": g.version, "tag": g.tag, "outcome": outcome})
    _refresh(m)
    write_manifest(mirror, m)
    log.info("%s: wrote %d day(s) %s..%s (%d changed), revision %s, finalThrough %s", PRODUCT, len(buffer), days[0], days[-1], len(changed), m["revision"], m["finalThrough"])
    return out


# --- a run -------------------------------------------------------------------------


def _items(body: bytes) -> int:
    try:
        return len(json.loads(body)["items"])
    except (ValueError, KeyError, TypeError):
        raise imerg.ImergFormatError("CMR's search answered something that isn't a UMM-G result") from None


def run_update(mirror: zarrstore.Mirror, client: polite.PoliteClient, today: dt.date, start_from: dt.date | None = None, max_days: int | None = None, budget: chirps_final.Budget | None = None, now=imerg._iso_now, workdir: str | None = None) -> dict:
    """One run (see the module header). Held under the product's lease."""
    budget = budget or chirps_final.Budget(None, REQUEST_RESERVE_S)
    yesterday = today - dt.timedelta(days=1)
    with lease.hold(mirror, PRODUCT):
        m = read_manifest(mirror) or new_manifest()
        if start_from is not None:
            write_walk(mirror, start_from, now())
        walk = read_walk(mirror)
        cursor = walk or (dt.date.fromisoformat(m["finalThrough"]) + dt.timedelta(days=1) if m["finalThrough"] else RECORD_START)
        held = held_days(m)

        copied: list[dict] = []
        buffer: list = []
        unlisted = {"count": 0, "first": None, "last": None}
        fetched, searches, stopped = 0, 0, "up_to_date"

        def do_flush():
            nonlocal buffer, held
            b, buffer = buffer, []
            copied.extend(flush(mirror, m, b, now))
            held = held_days(m)

        try:
            while cursor <= yesterday and stopped == "up_to_date":
                if not budget.allows(0.0):
                    stopped = "deadline"
                    break
                res = imerg.ask(mirror, client, imerg.search_url(cursor, yesterday, COLLECTION, PAGE_SIZE, "start_date"), today, now, PRODUCT)
                searches += 1
                body = res.body or b""
                listed = imerg.parse_search(body, cursor, yesterday, COLLECTION)
                full = _items(body) >= PAGE_SIZE
                if full and listed:
                    listed.pop(max(listed))  # its other version may open the next page
                    if not listed:
                        raise imerg.ImergFormatError(f"CMR's page of {PAGE_SIZE} granules from {cursor} holds one day only")
                if not listed:
                    break  # caught up: nothing newer is published yet
                last = max(listed)
                for d in (cursor + dt.timedelta(days=k) for k in range((last - cursor).days)):
                    if d not in listed:
                        unlisted["count"] += 1
                        unlisted["first"] = unlisted["first"] or d.isoformat()
                        unlisted["last"] = d.isoformat()
                for day, g in sorted(listed.items()):
                    if day in held and held[day]["url"] == g.url:
                        continue  # held from this granule: no request
                    if max_days is not None and fetched >= max_days:
                        stopped = "max_days"
                        break
                    if not budget.allows(0.0):
                        stopped = "deadline"
                        log.info("%s: stopping before %s, too little time left; the next run continues", PRODUCT, day)
                        break
                    if buffer and (buffer[0][0].day.year, buffer[0][0].day.month) != (day.year, day.month):
                        do_flush()
                    with tempfile.TemporaryDirectory(prefix="imerg-final-", dir=workdir) as tmp:
                        path = Path(tmp) / "day.nc4"
                        r = imerg.ask(mirror, client, imerg.subset_url(g), today, now, PRODUCT, dest=str(path))
                        if r.not_modified:
                            raise imerg.ImergFormatError(f"{g.url} answered 304 to an unconditional GET")
                        values = imerg.read_region(str(path), day)
                    buffer.append((g, values, r))
                    fetched += 1
                if stopped != "up_to_date":
                    break
                do_flush()
                cursor = last + dt.timedelta(days=1)
                if walk is not None:
                    write_walk(mirror, cursor, now())
                if not full:
                    break  # the short page was the last one
        finally:
            if buffer:
                do_flush()  # what was fetched is kept, whatever stopped the run

        if walk is not None and stopped == "up_to_date":
            clear_walk(mirror)
            log.info("%s: the re-walk is caught up; cursor removed", PRODUCT)
        if unlisted["count"]:
            log.warning("%s: CMR lists no granule for %d day(s) between %s and %s: not held", PRODUCT, unlisted["count"], unlisted["first"], unlisted["last"])
        if stopped == "up_to_date" and copied:
            stopped = "copied"
        return {
            "copied": len(copied),
            "added": sum(c["outcome"] == "added" for c in copied),
            "changed": sum(c["outcome"] == "changed" for c in copied),
            "first": copied[0]["day"] if copied else None,
            "last": copied[-1]["day"] if copied else None,
            "versions": sorted({c["version"] for c in copied}),
            "unlisted": unlisted,
            "searches": searches,
            "stopped": stopped,
            "walking": read_walk(mirror) is not None,
        }


# --- the Lambda entry (lambda_handler.py dispatches here) ------------------------------


def handle(event, context=None, s3_client=None, opener=None, metrics=None, today=None, clock=None, sleep=None, secrets_client=None, edl_opener=None):
    """Run one `imerg_final` event; imerg.handle's shape, the same injectables."""
    source = os.environ.get("FEED_SOURCE", "fixtures")
    if source not in ("fixtures", "live"):
        raise RuntimeError(f"FEED_SOURCE must be fixtures or live, got {source!r}")
    day = (today or (lambda: dt.datetime.now(dt.UTC).date()))()
    ev = validate_event(event, day)
    mirror_url = os.environ.get("MIRROR_URL")
    if not mirror_url:
        raise RuntimeError("MIRROR_URL is not set (file:///abs/path or s3://bucket)")
    mirror = zarrstore.Mirror.from_url(mirror_url, s3_client=s3_client)
    live = source == "live"
    if metrics is None:
        metrics = cloudwatch.CloudWatchSink() if live else cloudwatch.LocalSink()
    stamp = (lambda: dt.datetime.fromtimestamp(clock(), dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")) if clock else imerg._iso_now

    def publish() -> int | None:
        return cloudwatch.publish_lag(PRODUCT, metrics, lambda: lag_days(read_manifest(mirror), day))

    def publish_token_days(value: int) -> None:
        try:
            metrics.publish_metric(earthdata.METRIC, PRODUCT, value)
        except Exception:
            log.exception("%s: could not publish %s", PRODUCT, earthdata.METRIC)

    def result(out: dict) -> dict:
        m = cloudwatch.answer(PRODUCT, lambda: read_manifest(mirror))
        return {"product": PRODUCT, "mode": ev["mode"], "source": source, "revision": m["revision"] if m else None, "finalThrough": m["finalThrough"] if m else None, "lagDays": lag, "requests": client.requests if client else 0, **out}

    client = None
    # Every exit from here publishes MirrorLagDays{Product=imerg_final}.
    try:
        refused = imerg.read_refused(mirror, PRODUCT)
        refused_at = refused["at"] if refused is not None and refused["day"] == day.isoformat() else None
        if refused_at is not None:
            log.info("%s: refused earlier today (%s); asking nothing until tomorrow (UTC)", PRODUCT, refused_at)
            lag = publish()
            return result({"copied": 0, "stopped": "refused_today", "refusedAt": refused_at})
        arn = None
        if opener is None and live:
            arn = os.environ.get("EARTHDATA_TOKEN_SECRET_ARN")
            if not arn:
                raise RuntimeError("EARTHDATA_TOKEN_SECRET_ARN is not set (infra/imerg.tf)")
        max_days = ev["maxDays"]
        try:
            budget = chirps_final.Budget(context, REQUEST_RESERVE_S, CALLS_AFTER_REQUEST)
            if opener is None:
                if live:
                    # Earthdata Login's token calls are gated on the same budget (earthdata.EdlClient.call).
                    opener = imerg.EarthdataOpener(imerg._live_token(imerg.fetch_token(arn, secrets_client), clock, sleep, edl_opener, publish_token_days, PRODUCT, budget=budget))
                else:
                    import imerg_fixture

                    opener = imerg_fixture.FakeEarthdata(latest=day - dt.timedelta(days=1), final_v07=FIXTURE_V07)
            client = polite.PoliteClient(
                contact=os.environ.get("INGEST_CONTACT"),
                min_interval=1.0 if live else 0.0,
                # A retry is waited out only while the wait and one more request still leave the reserve (polite.py,
                # "The time bound"): past that it raises RetryLater, the run writes what it fetched, and the next run continues.
                budget=budget,
                opener=opener,
                **({"sleep": sleep} if sleep else {}),
                **({"clock": clock} if clock else {}),
            )
            out = run_update(mirror, client, day, ev["from"], max_days, budget, stamp)
        except polite.StopRun as e:  # imerg.Refused (GES DISC), or earthdata.LoginRefused (Earthdata Login)
            if isinstance(e, earthdata.LoginRefused):
                imerg.login_refused(mirror, day, stamp(), e, publish_token_days, PRODUCT)
            else:  # its marker is written (imerg.ask)
                log.error("%s: %s answered HTTP %s; no more requests today (UTC)", PRODUCT, urllib.parse.urlparse(e.url).hostname, e.status)
            raise
    except lease.MirrorBusy as e:
        log.info("%s: %s; the run holding it does this work", PRODUCT, e)
        lag = publish()
        return result({"copied": 0, "stopped": "busy", "busy": str(e)})
    except BaseException:
        try:
            publish()
        except Exception:
            log.exception("%s: could not publish %s while failing", PRODUCT, cloudwatch.METRIC)
        raise
    lag = publish()
    return result(out)


if __name__ == "__main__":
    # Fixtures mode on this machine (ingest/README.md § IMERG Final):
    #   MIRROR_URL=file://$PWD/ingest/.mirror ingest/.venv/bin/python ingest/imerg_final.py [maxDays]
    import sys

    logging.basicConfig(level=logging.INFO, format="%(message)s")
    if os.environ.get("FEED_SOURCE", "fixtures") != "fixtures":
        sys.exit("imerg_final.py from the command line runs fixtures mode only (FEED_SOURCE=fixtures)")
    os.environ.setdefault("MIRROR_URL", f"file://{Path(__file__).resolve().parent / '.mirror'}")
    ev = {"product": PRODUCT, "mode": "update", **({"maxDays": int(sys.argv[1])} if len(sys.argv) > 1 else {})}
    print(json.dumps(handle(ev), indent=2))
