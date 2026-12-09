"""A stand-in for NASA's CMR search and GES DISC's OPeNDAP service (issue #604
R4-D), so FEED_SOURCE=fixtures runs imerg.py's live code with no network and
no Earthdata token. Not shipped in the Lambda image.

`FakeEarthdata` has the opener signature polite.PoliteClient expects
(`opener(request, timeout=…)`) and answers:

- **CMR** `GET https://cmr.earthdata.nasa.gov/search/granules.umm_json?…`
  with `short_name=GPM_3IMERGDL`, `version[]=07` (and `08`) and
  `temporal=<start>,<end>`: one UMM-G item per day in the window up to
  `latest` (yesterday by default, as IMERG Late is ~14 h behind), V07 for
  every day and V08 from `v08_from` on (when set), shaped like CMR's
  (GranuleUR, TemporalExtent, RelatedUrls with the OPeNDAP link);
  with `short_name=GPM_3IMERGDF` (IMERG Final, issue #1007): V07 for the
  days of `final_v07` (default 1998-01-01 to 2025-09-30, the real V07
  record) and V08 for those of `final_v08` (none by default). `sort_key`
  (`start_date` oldest first, `-start_date` newest first) and `page_size`
  are honoured as CMR does: the page is the first `page_size` items in
  that order, and `hits` counts them all;
- **OPeNDAP** `GET https://opendap.earthdata.nasa.gov/collections/…/granules/<GranuleUR>.dap.nc4?dap4.ce=…`:
  the constraint's index ranges cut out of fixtures/imerg's synthetic global
  field for that day, written as NetCDF-4 in IMERG's real layout
  (make_imerg_fixture.write), so the job's subsetting and reading run for
  real.

`refuse` maps a host to a status (403, 401) to play a refusal; `token`, when
set, makes OPeNDAP answer 401 to a request without `Authorization: Bearer
<token>`. `requests` records (url, headers) for every call.
"""

from __future__ import annotations

import datetime as dt
import email.message
import io
import json
import re
import sys
import tempfile
import urllib.error
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "fixtures" / "imerg"))

import make_imerg_fixture as fx  # noqa: E402

CMR = "https://cmr.earthdata.nasa.gov/search/granules.umm_json"
OPENDAP = "https://opendap.earthdata.nasa.gov/collections/"
LATE = "GPM_3IMERGDL"
FINAL = "GPM_3IMERGDF"
#: Collection concept ids by (short name, version). The V07 ids are CMR's real ones (read 2026-12-09); V08's are invented.
_COLLECTION = {(LATE, "07"): "C2723754859-GES_DISC", (LATE, "08"): "C9999999999-GES_DISC", (FINAL, "07"): "C2723754864-GES_DISC", (FINAL, "08"): "C9999999998-GES_DISC"}
#: Each collection's file tags (Final V07's granules are V07B, as GES DISC's are).
_TAG = {(LATE, "07"): "V07C", (LATE, "08"): "V08A", (FINAL, "07"): "V07B", (FINAL, "08"): "V08A"}
_PREFIX = {LATE: fx.LATE_PREFIX, FINAL: fx.FINAL_PREFIX}
#: The real IMERG V07 Final record (CMR's collection TemporalExtents, read 2026-12-09).
FINAL_V07 = (dt.date(1998, 1, 1), dt.date(2025, 9, 30))
_CE = re.compile(r"^/precipitation\[(\d+):1:(\d+)\]\[(\d+):1:(\d+)\]\[(\d+):1:(\d+)\]")
_GRANULE = re.compile(r"/granules/(GPM_3IMERGD[LF])\.(\d{2}):(3B-DAY-L|3B-DAY)\.MS\.MRG\.3IMERG\.(\d{8})-S000000-E235959\.(V\d{2}[A-Z])\.nc4\.dap\.nc4$")


class _Response(io.BytesIO):
    def __init__(self, body: bytes, status: int, headers: email.message.Message, url: str):
        super().__init__(body)
        self.status = status
        self.headers = headers
        self.url = url

    def geturl(self):
        return self.url


def _headers(pairs: dict) -> email.message.Message:
    h = email.message.Message()
    for k, v in pairs.items():
        h[k] = v
    return h


def file_name(day: dt.date, version: str, short_name: str = LATE) -> str:
    return fx.file_name(day, _TAG[short_name, version], _PREFIX[short_name])


def granule_ur(day: dt.date, version: str, short_name: str = LATE) -> str:
    return f"{short_name}.{version}:{file_name(day, version, short_name)}"


def opendap_url(day: dt.date, version: str, short_name: str = LATE) -> str:
    return f"{OPENDAP}{_COLLECTION[short_name, version]}/granules/{urllib.parse.quote(granule_ur(day, version, short_name), safe='')}"


def umm_item(day: dt.date, version: str, short_name: str = LATE) -> dict:
    name = file_name(day, version, short_name)
    return {
        "meta": {"concept-id": f"G{day:%Y%m%d}{version}-GES_DISC", "provider-id": "GES_DISC"},
        "umm": {
            "GranuleUR": granule_ur(day, version, short_name),
            "TemporalExtent": {"RangeDateTime": {"BeginningDateTime": f"{day.isoformat()}T00:00:00.000Z", "EndingDateTime": f"{day.isoformat()}T23:59:59.999Z"}},
            "CollectionReference": {"ShortName": short_name, "Version": version},
            "RelatedUrls": [
                {"URL": f"https://data.gesdisc.earthdata.nasa.gov/data/GPM_L3/{short_name}.{version}/{day:%Y/%m}/{name}", "Type": "GET DATA"},
                {"URL": f"s3://gesdisc-cumulus-prod-protected/GPM_L3/{short_name}.{version}/{day:%Y/%m}/{name}", "Type": "GET DATA VIA DIRECT ACCESS"},
                {"URL": "https://data.gesdisc.earthdata.nasa.gov/s3credentials", "Type": "VIEW RELATED INFORMATION"},
                {"URL": opendap_url(day, version, short_name), "Type": "USE SERVICE API", "Subtype": "OPENDAP DATA"},
            ],
        },
    }


class FakeEarthdata:
    def __init__(self, latest: dt.date | None = None, v08_from: dt.date | None = None, refuse: dict | None = None, token: str | None = None, missing: set | None = None, values=None, final_v07: tuple | None = FINAL_V07, final_v08: tuple | None = None):
        self.latest = latest or (dt.datetime.now(dt.UTC).date() - dt.timedelta(days=1))
        self.v08_from = v08_from
        self.final_v07 = final_v07  # (first, last) days Final V07 lists, or None
        self.final_v08 = final_v08
        self.refuse = dict(refuse or {})
        self.token = token
        self.missing = set(missing or ())  # days CMR lists no granule for (either collection)
        self.values = values  # optional (day, version) -> (lon, lat) array override
        self.requests: list[tuple[str, dict]] = []

    def __call__(self, req, timeout=None):
        url = req.full_url
        headers = {k.title(): v for k, v in req.header_items()}
        self.requests.append((url, headers))
        host = urllib.parse.urlparse(url).hostname
        if host in self.refuse:
            raise urllib.error.HTTPError(url, self.refuse[host], "Refused", _headers({}), None)
        if url.startswith(CMR + "?"):
            return self._search(url)
        if url.startswith(OPENDAP):
            if self.token is not None and headers.get("Authorization") != f"Bearer {self.token}":
                raise urllib.error.HTTPError(url, 401, "Unauthorized", _headers({}), None)
            return self._subset(url)
        raise urllib.error.HTTPError(url, 404, "Not Found", _headers({}), None)

    def _lists(self, short_name: str, day: dt.date, version: str) -> bool:
        if day in self.missing:
            return False
        if short_name == LATE:
            return day <= self.latest and (version == "07" or (version == "08" and self.v08_from is not None and day >= self.v08_from))
        span = {"07": self.final_v07, "08": self.final_v08}.get(version)
        return span is not None and span[0] <= day <= span[1]

    def _search(self, url: str):
        q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
        short_name = (q.get("short_name") or [""])[0]
        if short_name not in (LATE, FINAL) or len(q["short_name"]) != 1:
            raise urllib.error.HTTPError(url, 400, "Bad Request", _headers({}), None)
        start, end = (dt.date.fromisoformat(s[:10]) for s in q["temporal"][0].split(","))
        sort_key = (q.get("sort_key") or ["start_date"])[0]
        page_size = int((q.get("page_size") or ["10"])[0])
        if sort_key not in ("start_date", "-start_date") or not 1 <= page_size <= 2000:
            raise urllib.error.HTTPError(url, 400, "Bad Request", _headers({}), None)
        if short_name == LATE:
            end = min(end, self.latest)
        else:
            spans = [s for s in (self.final_v07, self.final_v08) if s is not None]
            start = max(start, min((s[0] for s in spans), default=start))
            end = min(end, max((s[1] for s in spans), default=start - dt.timedelta(days=1)))
        listed = []
        day = start
        while day <= end:
            for v in q.get("version[]", []):
                if self._lists(short_name, day, v):
                    listed.append((day, v))
            day += dt.timedelta(days=1)
        if sort_key.startswith("-"):
            listed.sort(key=lambda dv: dv[0], reverse=True)
        items = [umm_item(d, v, short_name) for d, v in listed[:page_size]]
        body = json.dumps({"hits": len(listed), "took": 1, "items": items}).encode()
        return _Response(body, 200, _headers({"Content-Type": "application/vnd.nasa.cmr.umm_results+json", "CMR-Hits": str(len(listed))}), url)

    def _subset(self, url: str):
        u = urllib.parse.urlparse(url)
        m = _GRANULE.search(urllib.parse.unquote(u.path))
        ce = urllib.parse.parse_qs(u.query).get("dap4.ce", [""])[0]
        c = _CE.match(ce)
        if not m or not c:
            raise urllib.error.HTTPError(url, 400, "Bad Request", _headers({}), None)
        version, day = m[2], dt.datetime.strptime(m[4], "%Y%m%d").date()
        t0, t1, x0, x1, y0, y1 = (int(g) for g in c.groups())
        if (t0, t1) != (0, 0) or not (0 <= x0 <= x1 < fx.NLON and 0 <= y0 <= y1 < fx.NLAT):
            raise urllib.error.HTTPError(url, 400, "Bad Request", _headers({}), None)
        values = self.values(day, version) if self.values else None
        with tempfile.TemporaryDirectory(prefix="imerg-fake-") as tmp:
            path = fx.write(Path(tmp) / "subset.nc4", day, values, slice(x0, x1 + 1), slice(y0, y1 + 1))
            body = path.read_bytes()
        return _Response(body, 200, _headers({"Content-Type": "application/x-netcdf;ver=4", "Content-Length": str(len(body))}), url)
