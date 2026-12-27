"""An independent Python implementation of the water-balance model's core
daily chain, written only from the documentation (verify/README.md says which
parts and which docs). It never reads packages/engine/src: where the docs
don't say what the engine does, that is a documentation finding, fixed in
docs/model.md from the engine's observed outputs, not from its code.

Stdlib only. `run(input_doc)` takes a ModelInput document (the JSON the
engine's `runModel` takes) and returns
    { startDate, endDate, days, series: [{ nodeId, key, values }], diag, summary }
with NaN where a day has no value.

Phase 1 covers: rain used (source order, threshold, CHIRPS fill with the
monthly bias factors, zero-rain runs and multi-day accumulations as
documented), GR4J, crop demand with the soil-water store and efficiency /
return share (N1), the farm dam balance (evaporation, rain on the dam,
seepage and its return share, minimum operating level, spill), routing down
the tree, dam-to-dam transfers (priority, bands at each rule's reserve, pro
rata, the receiver's room; and, engine 1.86.0, a dam rule out of the
catchment, which has no receiver) and the EWR at sites with its attribution (Q17).
Phase 2a adds boreholes and stream depletion (§2.7d), allocations, the
licence cap and full-allocation runs (§2.12a, with the summary's capReached,
limitBound and scaled rows), demand factors (§2.3 item 4a), demand objects
and the basic-needs floor (§2.7f), river off-takes and canal seepage (§2.6a),
other water users (§2.7c), supply rules and the river pump (§2.7e), dam
survey curves and releases (§2.7a) and hands-off flows with River to dam by
month (§2.7h). Per-unit rain (§2.4h) and, engine 1.91.0, rainfall stations
(§2.4i: the catchment's and each land unit's station × the MAP ratio, the
area's CHIRPS × the station pairing's factors on the gaps). Phase 2b adds, among
others (verify/README.md), listed CHIRPS fit ranges (§2.4b *Fit period and
per-range factors*). `unsupported(input_doc)` lists what an input uses beyond
that.
"""

from __future__ import annotations

import datetime as _dt
import copy
import math

NAN = float("nan")


class Refused(Exception):
    """A run the documentation says the engine refuses."""

# --------------------------------------------------------------------------
# Calendar (docs/model.md §2.1, §2.3): water-year months Oct … Sep.
# --------------------------------------------------------------------------

DAYS_IN_WY_MONTH = [31, 30, 31, 31, 28.25, 31, 30, 31, 30, 31, 31, 30]


def iso_to_ord(s: str) -> int:
    return _dt.date.fromisoformat(s).toordinal()


def ord_to_iso(o: int) -> str:
    return _dt.date.fromordinal(o).isoformat()


def wy_month(o: int) -> int:
    """Water-year month index 0 (Oct) … 11 (Sep) of a day ordinal."""
    return (_dt.date.fromordinal(o).month - 10) % 12


def cal_month(o: int) -> int:
    return _dt.date.fromordinal(o).month


def water_year(o: int) -> int:
    """A water year is labelled by the calendar year its October falls in."""
    d = _dt.date.fromordinal(o)
    return d.year if d.month >= 10 else d.year - 1


def calendar_days_in_month(o: int) -> int:
    d = _dt.date.fromordinal(o)
    nxt = _dt.date(d.year + (d.month == 12), d.month % 12 + 1, 1)
    return (nxt - _dt.date(d.year, d.month, 1)).days


def month_days(settings: dict) -> list[float]:
    days = list(DAYS_IN_WY_MONTH)
    days[4] = settings["februaryDays"]
    return days


# --------------------------------------------------------------------------
# Settings: the documented defaults (docs/model.md, project.ts shape) with the
# input's settings merged over them, nested objects one level deep.
# --------------------------------------------------------------------------


def default_settings() -> dict:
    return {
        "februaryDays": 28.25,
        "effectiveRainFraction": 0.65,
        "effectiveRainFractionMonthly": None,
        "effectiveRainStoreMm": 25,
        "lakeEvapFactor": 0.75,
        "lakeEvapFactorMonthly": None,
        "apanMm": [0] * 12,
        "gr4j": {"x1": 350, "x2": 0, "x3": 90, "x4": 1.7, "warmupDays": 365},
        "panCoefficient": [0.7] * 12,
        "pe": {"kind": "pan"},
        "chirpsBiasCorrection": "monthly",
        "zeroRainRuns": {
            "mode": "missing",
            "keepDry": [],
            "missing": [],
            "accumulationMode": "spread",
            "keepReadings": [],
            "addAccumulations": [],
            "fillAboveChirpsMm": 2,
        },
        "calibration": {"rainThresholdMm": 2, "catchmentAreaKm2": None},
        "ewrPragmaticM3PerDay": [0] * 12,
        "simulationStart": None,
        "simulationEnd": None,
        "dataQuality": {"zeroRunMinWetDays": 60},
    }


def merge_settings(raw: dict) -> dict:
    s = default_settings()
    for k, v in (raw or {}).items():
        if isinstance(v, dict) and isinstance(s.get(k), dict):
            s[k] = {**s[k], **v}
        else:
            s[k] = v
    return s


# --------------------------------------------------------------------------
# Series
# --------------------------------------------------------------------------


class Series:
    def __init__(self, doc: dict | None):
        self.start = iso_to_ord(doc["startDate"]) if doc else 0
        self.values = list(doc["values"]) if doc else []

    def __bool__(self) -> bool:
        return bool(self.values)

    @property
    def end(self) -> int:
        return self.start + len(self.values) - 1

    def get(self, o: int):
        i = o - self.start
        if 0 <= i < len(self.values):
            v = self.values[i]
            if v is None or (isinstance(v, float) and not math.isfinite(v)):
                return None
            return v
        return None


def valid(v) -> bool:
    """A reading the CHIRPS fit and the checks use: present, finite, ≥ 0."""
    return v is not None and math.isfinite(v) and v >= 0


def period_days(p: dict) -> range:
    if "waterYear" in p and p.get("waterYear") is not None:
        y = int(p["waterYear"])
        return range(_dt.date(y, 10, 1).toordinal(), _dt.date(y + 1, 9, 30).toordinal() + 1)
    return range(iso_to_ord(p["start"]), iso_to_ord(p["end"]) + 1)


def dated_periods_ok(periods) -> bool:
    """§2.4c–d: `keepDry`, `missing`, `keepReadings` and `addAccumulations`
    are lists of periods: a water year or a date range (start ≤ end), each
    with a reason. model.md doesn't say what a run does with an entry of any
    other shape, so verify/ refuses those by name rather than guess."""
    if not isinstance(periods, list):
        return False
    for p in periods:
        if not isinstance(p, dict) or not isinstance(p.get("reason"), str) or not p["reason"].strip():
            return False
        y = p.get("waterYear")
        if y is not None:
            if not isinstance(y, int) or isinstance(y, bool) or "start" in p or "end" in p:
                return False
            continue
        a, b = _iso_day(p.get("start")), _iso_day(p.get("end"))
        if a is None or b is None or a > b:
            return False
    return True


def days_of(periods) -> set[int]:
    out: set[int] = set()
    for p in periods or []:
        out.update(period_days(p))
    return out


# --------------------------------------------------------------------------
# Rain (docs/model.md §2.4b–§2.4d, §2.10a)
# --------------------------------------------------------------------------

ZERO_RUN_PLAIN_DAYS = 180
CLIMATOLOGY_MIN_DAYS_PER_MONTH = 56
LOW_VS_CHIRPS_MIN_DAYS = 180
LOW_VS_CHIRPS_MIN_MM = 50
RATIO_BASELINE_MIN_YEARS = 5
FIT_MIN_DAYS = 90
FIT_MIN_MM = 50
FACTOR_MIN, FACTOR_MAX = 0.25, 4.0
ACC_MIN_MM = 20
ACC_MIN_RUN_DAYS = 3
ACC_READING_DAY_SHARE = 0.25
ACC_RUN_SHARE = 0.5
ACC_MAX_RUN_DAYS = 92
ACC_MAX_BLANK_DAYS = 7
KEEP_DRY_DOUBT_MIN_MM = 50
KEEP_DRY_DOUBT_ANNUAL_SHARE = 0.25


def flagged_zero_runs(c: Series, min_wet_days: int) -> list[list[int]]:
    """§2.10a: runs of exact zeros with 60+ days in the series' six wettest
    calendar months, or 180+ days when there is no usable climatology."""
    if not c:
        return []
    sums = [0.0] * 13
    counts = [0] * 13
    for i, v in enumerate(c.values):
        if valid(v):
            m = cal_month(c.start + i)
            sums[m] += v
            counts[m] += 1
    usable = all(counts[m] >= CLIMATOLOGY_MIN_DAYS_PER_MONTH for m in range(1, 13)) and any(
        sums[m] > 0 for m in range(1, 13)
    )
    wet: set[int] = set()
    if usable:
        means = sorted(range(1, 13), key=lambda m: (-(sums[m] / counts[m]), m))
        wet = set(means[:6])
    runs: list[list[int]] = []
    cur: list[int] = []
    for i, v in enumerate(c.values):
        o = c.start + i
        if v is not None and math.isfinite(v) and v == 0:
            cur.append(o)
        else:
            if cur:
                runs.append(cur)
            cur = []
    if cur:
        runs.append(cur)
    out = []
    for r in runs:
        if usable:
            if sum(1 for o in r if cal_month(o) in wet) >= min_wet_days:
                out.append(r)
        elif len(r) >= ZERO_RUN_PLAIN_DAYS:
            out.append(r)
    return out


def low_vs_chirps_years(c: Series, h: Series) -> set[int]:
    """§2.10a: water years whose catchment/CHIRPS ratio is below 50 % of the
    record's usual (median) ratio."""
    if not c or not h:
        return set()
    per: dict[int, list[float]] = {}
    for i, v in enumerate(c.values):
        o = c.start + i
        w = h.get(o)
        if valid(v) and valid(w):
            acc = per.setdefault(water_year(o), [0, 0.0, 0.0])
            acc[0] += 1
            acc[1] += v
            acc[2] += w
    judged = {y: a[1] / a[2] for y, a in per.items() if a[0] >= LOW_VS_CHIRPS_MIN_DAYS and a[2] >= LOW_VS_CHIRPS_MIN_MM}
    if len(judged) >= RATIO_BASELINE_MIN_YEARS:
        vals = sorted(judged.values())
        n = len(vals)
        usual = vals[n // 2] if n % 2 else (vals[n // 2 - 1] + vals[n // 2]) / 2
    else:
        usual = 1.0
    return {y for y, r in judged.items() if r < 0.5 * usual}


class ChirpsFactors:
    """The §2.4b factors a day's CHIRPS takes: one set of 13 (index = calendar
    month, None = no factor) for the whole record, or with listed fit ranges
    (*Fit period and per-range factors*) one set per range, a day taking its
    water year's range's."""

    def __init__(self, sets: list, ranges=None):
        self.sets = sets
        self.ranges = ranges

    def at(self, o: int):
        if self.ranges is None:
            return self.sets[0][cal_month(o)]
        return self.sets[fit_range_of_year(self.ranges, water_year(o))][cal_month(o)]

    def any(self) -> bool:
        return any(f is not None for fs in self.sets for f in fs[1:])

    def off(self) -> "ChirpsFactors":
        return ChirpsFactors([[None] * 13], None)


FIT_RANGE_YEAR_MIN, FIT_RANGE_YEAR_MAX = 1800, 2200
FIT_RANGE_REASON_MAX = 500
FIT_RANGES_MAX = 100


def fit_ranges(settings: dict):
    """`settings.chirpsFitPeriod` (§2.4b *Fit period*): None for 'all' (one
    fit over every year), else the listed ranges as (fromWaterYear,
    toWaterYear), inclusive water years (each the calendar year its
    1 October falls in). A usable range is what the API accepts (api.md):
    whole years 1800–2200 in order, a reason of 1–500 characters once
    trimmed, no other field, among the first 100 entries. Any other is
    ignored, one by one, with a warning, and so is a range that shares a
    year with a usable one listed before it. A list with no usable range
    left (an empty one too), or a setting that is neither 'all' nor a list,
    is the whole record, as 'all' (settled from runModel, probes
    `chirps-fit-ranges-invalid-*`)."""
    fp = settings.get("chirpsFitPeriod")
    if not isinstance(fp, list):
        return None
    out: list = []
    for r in fp[:FIT_RANGES_MAX]:
        if not isinstance(r, dict):
            continue
        if any(k not in ("fromWaterYear", "toWaterYear", "reason") for k in r):
            continue
        a, b = r.get("fromWaterYear"), r.get("toWaterYear")
        ok = all(isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x) and x == int(x) for x in (a, b))
        if not ok or a > b or a < FIT_RANGE_YEAR_MIN or b > FIT_RANGE_YEAR_MAX:
            continue
        reason = r.get("reason").strip() if isinstance(r.get("reason"), str) else ""
        if not reason or len(reason) > FIT_RANGE_REASON_MAX:
            continue
        if any(a <= b2 and a2 <= b for a2, b2 in out):
            continue
        out.append((int(a), int(b)))
    return out or None


def fit_range_of_year(ranges, y: int) -> int:
    """§2.4b: the range that holds water year y; a year between two ranges
    takes the nearer, the later one on a tie; a year before the first or
    after the last takes that one."""
    best = None
    for k, (a, b) in enumerate(ranges):
        d = a - y if y < a else y - b if y > b else 0
        if best is None or d < best[0] or (d == best[0] and a > ranges[best[1]][0]):
            best = (d, k)
    return best[1]


def _fit_sums(c: Series, h: Series, left_out_days: set[int], left_out_years: set[int], ranges):
    """Σ catchment, Σ CHIRPS and the shared days per calendar month, one row
    per listed range (one row for the whole record). A year outside every
    range is in no row."""
    rows = [([0.0] * 13, [0.0] * 13, [0] * 13) for _ in (ranges or [None])]
    if c and h:
        for i, v in enumerate(c.values):
            o = c.start + i
            y = water_year(o)
            if o in left_out_days or y in left_out_years:
                continue
            w = h.get(o)
            if valid(v) and valid(w):
                if ranges is None:
                    k = 0
                else:
                    k = next((j for j, (a, b) in enumerate(ranges) if a <= y <= b), None)
                    if k is None:
                        continue
                sc, sh, n = rows[k]
                m = cal_month(o)
                sc[m] += v
                sh[m] += w
                n[m] += 1
    return rows


def _fit_from(sc, sh, n, fallback=None):
    """A month's own ratio with 90 shared days and 50 mm of CHIRPS, else the
    pooled ratio with the same minimums, else `fallback`'s month (the fit
    over all the listed ranges together), else None; clamped to 0.25–4."""
    pc, ph, pn = sum(sc), sum(sh), sum(n)
    pooled = pc / ph if pn >= FIT_MIN_DAYS and ph >= FIT_MIN_MM else None
    out: list = [None] * 13
    for m in range(1, 13):
        f = sc[m] / sh[m] if n[m] >= FIT_MIN_DAYS and sh[m] >= FIT_MIN_MM else pooled
        if f is None:
            out[m] = fallback[m] if fallback is not None else None
        else:
            out[m] = min(FACTOR_MAX, max(FACTOR_MIN, f))
    return out


def fit_chirps_factors(c: Series, h: Series, left_out_days: set[int], left_out_years: set[int], ranges=None) -> ChirpsFactors:
    """§2.4b: factor(m) = Σ catchment / Σ CHIRPS over the shared days of
    calendar month m, with the minimum sample, the pooled fallback and the
    clamp. With listed fit ranges, one set per range fitted only on its
    water years; a month short in its range takes the range's pooled factor,
    and with too little for that, that month's factor over all the listed
    ranges together (years outside every range are in no fit)."""
    rows = _fit_sums(c, h, left_out_days, left_out_years, ranges)
    if ranges is None:
        return ChirpsFactors([_fit_from(*rows[0])], None)
    together = _fit_from(*[[sum(r[j][m] for r in rows) for m in range(13)] for j in range(3)])
    out = ChirpsFactors([_fit_from(*r, fallback=together) for r in rows], ranges)
    # Coverage: months that fell back to all the ranges together (the range has neither its own nor a pooled factor).
    out.record_months = sum(
        1 for (sc, sh, n), fs in zip(rows, out.sets) if not (sum(n) >= FIT_MIN_DAYS and sum(sh) >= FIT_MIN_MM)
        for m in range(1, 13) if not (n[m] >= FIT_MIN_DAYS and sh[m] >= FIT_MIN_MM) and fs[m] is not None
    )
    out.pooled_months = sum(
        1 for sc, sh, n in rows if sum(n) >= FIT_MIN_DAYS and sum(sh) >= FIT_MIN_MM
        for m in range(1, 13) if not (n[m] >= FIT_MIN_DAYS and sh[m] >= FIT_MIN_MM)
    )
    return out


def corrected_chirps(h: Series, factors: ChirpsFactors, o: int, apply: bool):
    w = h.get(o)
    if w is None:
        return None
    f = factors.at(o) if apply else None
    return w * f if f is not None else w


def detect_accumulations(c: Series, h: Series, factors, blocked: set[int], missing: set[int]):
    """§2.4d: reading ≥ 20 mm after ≥ 3 blank days in a row (engine ≥ 1.84.0:
    a recorded 0 is a reading and ends the run, unless §2.4c sets it aside as
    a flagged zero run, which `missing` then holds; before, days of 0 counted
    too); CHIRPS × the factors (raw where a month has none) little on the
    reading day ± 1 and a lot over the window's run days (the day before the
    reading left out). Engine ≥ 1.70.0: a day listed as missing reads as
    blank, and more than 7 blank days straight before the reading is an
    outage, not a run; the reading is judged over the outage's last 92 days
    instead and, when it passes, set aside. Returns (windows, set-aside
    reading days)."""
    wins = []
    set_aside = []
    if not c or not h:
        return wins, set_aside

    def ch(o):
        v = corrected_chirps(h, factors, o, True)
        return 0.0 if v is None else v

    def blank(j):
        u = c.values[j]
        return (c.start + j) in missing or u is None or (isinstance(u, float) and not math.isfinite(u))

    for i, v in enumerate(c.values):
        if blank(i) or v < ACC_MIN_MM:
            continue
        r = c.start + i
        j = i - 1
        while j >= 0 and blank(j):
            j -= 1
        n = i - 1 - j
        k = n
        outage = 0
        if n > ACC_MAX_BLANK_DAYS:
            outage = n
            k = 0
        if h.get(r) is None:
            continue
        if k >= ACC_MIN_RUN_DAYS:
            run_days = list(range(r - min(k, ACC_MAX_RUN_DAYS), r))
        elif k == 0 and outage > 0:
            run_days = list(range(r - min(outage, ACC_MAX_RUN_DAYS), r))
        else:
            continue
        if ch(r - 1) + ch(r) + ch(r + 1) >= ACC_READING_DAY_SHARE * v:
            continue
        if sum(ch(o) for o in run_days if o != r - 1) < ACC_RUN_SHARE * v:
            continue
        if k == 0:
            if r not in blocked:
                set_aside.append(r)
            continue
        window = run_days + [r]
        if any(o in blocked for o in window):
            continue
        wins.append({"days": window, "reading": r, "total": v})
    return wins, set_aside


def listed_accumulations(periods, c: Series, barred: set[int]) -> tuple[list[dict], int]:
    """§2.4d `addAccumulations`: each period is a window whose last day is
    the reading day and whose total is every reading in it. One that touches
    a barred day (a listed missing period, or a rain-source period, §2.4e)
    or an earlier listed window that the run took is skipped. "Earlier" is by
    date, whatever the order of the list: §2.4d doesn't say which, and this
    is what runModel does (README.md § Findings). Returns (windows,
    skipped)."""
    out: list[dict] = []
    taken: set[int] = set()
    skipped = 0
    for p in sorted(periods or [], key=lambda q: period_days(q)[0]):
        days = list(period_days(p))
        if any(o in barred or o in taken for o in days):
            skipped += 1
            continue
        taken.update(days)
        out.append({"days": days, "reading": days[-1], "total": sum(v for v in map(c.get, days) if valid(v))})
    return out, skipped


def usual_annual_rain(c: Series) -> float:
    """§2.4b *Keep-dry guard*: Σ over the calendar months of the series' own
    mean daily rain × the month's days. 0 without a usable climatology
    (§2.10a: too few days in some calendar month), which leaves the guard its
    50 mm: §2.4b doesn't say, runModel does this."""
    sums, counts = [0.0] * 13, [0] * 13
    for i, v in enumerate(c.values):
        if valid(v):
            m = cal_month(c.start + i)
            sums[m] += v
            counts[m] += 1
    if any(counts[m] < CLIMATOLOGY_MIN_DAYS_PER_MONTH for m in range(1, 13)):
        return 0.0
    return sum(sums[m] / counts[m] * (28.25 if m == 2 else calendar_days_in_month(_dt.date(2001, m, 1).toordinal())) for m in range(1, 13))


def doubted_keep_dry_years(runs: list, kept: set[int], c: Series, h: Series, factors: ChirpsFactors, apply: bool) -> set[int]:
    """§2.4b *Keep-dry guard*: the water years of the kept days of each
    flagged run over whose kept days the corrected CHIRPS adds up to more
    than max(50 mm, 25 % of the usual annual rain)."""
    out: set[int] = set()
    for run_ in runs:
        days = [o for o in run_ if o in kept]
        if not days:
            continue
        mm = sum(corrected_chirps(h, factors, o, apply) for o in days if valid(h.get(o)))
        if mm > max(KEEP_DRY_DOUBT_MIN_MM, KEEP_DRY_DOUBT_ANNUAL_SHARE * usual_annual_rain(c)):
            out.update(water_year(o) for o in days)
    return out


RAIN_SOURCE_SERIES = "rain_catchment_alt_mm"


def _iso_day(v):
    """An ISO date's ordinal, or None when it isn't one."""
    try:
        return iso_to_ord(v) if isinstance(v, str) and len(v) == 10 else None
    except ValueError:
        return None


RAIN_SOURCE_MAX = 100
RAIN_SOURCE_KEYS = ("start", "end", "series", "factors", "provenance", "fitReference", "fallback", "gaugeInChirps", "quantileMap", "reason")
RAIN_SOURCE_PROVENANCE_KEYS = ("source", "fittedFrom", "fittedTo", "method")


def rain_source_provenance_ok(pv) -> bool:
    """A fixed-factor period's provenance as api.md states it: exactly
    { source, fittedFrom, fittedTo, method }, source and method of 1–200
    characters, the dates YYYY-MM-DD with from ≤ to. api.md doesn't say
    whether an extra key or surrounding spaces are refused, so verify/
    takes neither (refused here, not compared)."""
    if not isinstance(pv, dict) or sorted(pv) != sorted(RAIN_SOURCE_PROVENANCE_KEYS):
        return False
    for k in ("source", "method"):
        v = pv[k]
        if not isinstance(v, str) or not 1 <= len(v) <= 200 or v != v.strip():
            return False
    a, b = _iso_day(pv["fittedFrom"]), _iso_day(pv["fittedTo"])
    return a is not None and b is not None and a <= b


RAIN_SOURCE_FIT_SERIES = ("rain_reanalysis_mm", "rain_chirps_mm")


def rain_source_fit_reference_ok(fr) -> bool:
    """api.md (settings.rainSource): a 'fit' period's fitReference is exactly
    { series, fromWaterYear, toWaterYear }, the series rain_reanalysis_mm or
    rain_chirps_mm, the water years whole numbers 1800–2200, from ≤ to."""
    if not isinstance(fr, dict) or sorted(fr) != ["fromWaterYear", "series", "toWaterYear"]:
        return False
    a, b = fr["fromWaterYear"], fr["toWaterYear"]
    if not all(isinstance(x, int) and not isinstance(x, bool) and 1800 <= x <= 2200 for x in (a, b)):
        return False
    return fr["series"] in RAIN_SOURCE_FIT_SERIES and a <= b


def _own_or_pooled(num: list, den: list, n: list) -> list:
    """§2.4e 'fit': one side's ratio per calendar month (index 1..12) with
    the §2.4b minimum sample: the month's own Σ ÷ Σ reference with 90 shared
    days and 50 mm of reference rain, else the pooled ratio over all months
    (the same minimums), else None. Not clamped: §2.4e clamps the result."""
    pn, pd_ = sum(n), sum(den)
    pooled = sum(num) / pd_ if pn >= FIT_MIN_DAYS and pd_ >= FIT_MIN_MM else None
    return [None] + [num[m] / den[m] if n[m] >= FIT_MIN_DAYS and den[m] >= FIT_MIN_MM else pooled for m in range(1, 13)]


def fit_rain_source_factors(p: dict, c: Series, alt: Series, ref: Series, untrusted: set[int], low_years: set[int]) -> list:
    """§2.4e 'fit': factor(m) = (Σ catchment ÷ Σ reference, month m, the
    reference era's water years) ÷ (Σ alternative ÷ Σ reference, month m,
    over the period), each ratio with the §2.4b minimum sample, the result
    clamped to 0.25–4. The catchment side reads only trusted days (outside
    every period, off the suspect days, outside the low-vs-CHIRPS years). A
    month with neither ratio on a side has no factor (None)."""
    fr = p["fitReference"]
    y0, y1 = fr["fromWaterYear"], fr["toWaterYear"]
    sc, sr, n = [0.0] * 13, [0.0] * 13, [0] * 13
    if c and ref:
        for i, v in enumerate(c.values):
            o = c.start + i
            y = water_year(o)
            if not (y0 <= y <= y1) or o in untrusted or y in low_years:
                continue
            w = ref.get(o)
            if valid(v) and valid(w):
                m = cal_month(o)
                sc[m] += v
                sr[m] += w
                n[m] += 1
    sa, sr2, n2 = [0.0] * 13, [0.0] * 13, [0] * 13
    if alt and ref:
        for o in range(iso_to_ord(p["start"]), iso_to_ord(p["end"]) + 1):
            v, w = alt.get(o), ref.get(o)
            if valid(v) and valid(w):
                m = cal_month(o)
                sa[m] += v
                sr2[m] += w
                n2[m] += 1
    era, own = _own_or_pooled(sc, sr, n), _own_or_pooled(sa, sr2, n2)
    out: list = [None] * 13
    for m in range(1, 13):
        if era[m] is not None and own[m] is not None and own[m] > 0:
            out[m] = min(FACTOR_MAX, max(FACTOR_MIN, era[m] / own[m]))
    return out


def rain_source_unsupported(doc: dict) -> list[str]:
    """What an input's rain-source periods (§2.4e) use beyond the part
    verify/ models: fixed factors on the alternative series, its gaps going
    to CHIRPS × the §2.4b factors, then the forecast, and fitted factors
    (a fitted period with a provenance is dropped, rain_source_kept). A
    named reanalysis fallback, the quantile map, a gauge that reports to
    CHIRPS (which needs a named fallback), a list the API would refuse
    (api.md: over 100 periods, an unknown key, a provenance that isn't its
    four valid fields, a `fitReference`, `fallback` or `quantileMap` key
    there at all, null included, a `gaugeInChirps` that isn't a boolean), and
    periods beside the catchment's station, §2.4h's gauge MAP (rule 2) or
    reference gauge, a scenario op or unreliable periods on the alternative
    gauge are refused by name."""
    s = doc.get("settings", {}) or {}
    raw = s.get("rainSource")
    out = []
    if not isinstance(raw, list):
        return ["rain-source periods the API would refuse"]
    # api.md (settings.rainSource): a list of 0–100 periods, each with only the keys below; a key that is there
    # counts whatever its value (null too), since "absent" is the only other form the API documents.
    if len(raw) > RAIN_SOURCE_MAX:
        out.append("rain-source periods the API would refuse (more than 100)")
    spans = []
    for p in raw:
        if not isinstance(p, dict):
            out.append("rain-source periods the API would refuse")
            continue
        # A fitted period with a `provenance` is dropped (§2.4e, rain_source_kept) and the run treats its days as if
        # it weren't listed, so its span is no period's: a later period may lie over it.
        dropped = p.get("factors") == "fit" and "provenance" in p
        if any(k not in RAIN_SOURCE_KEYS for k in p):
            out.append("rain-source periods the API would refuse (an unknown key)")
        if p.get("factors") == "fit" or "fitReference" in p:
            # 'fit' is modelled with the fitReference api.md describes; anything else about it the API refuses.
            if p.get("factors") != "fit" or not rain_source_fit_reference_ok(p.get("fitReference")):
                out.append("rain-source periods the API would refuse (fitReference)")
            # A fitted period with a `provenance` is dropped (§2.4e, rain_source_kept): modelled, so not refused.
        if "fallback" in p:
            out.append("rain-source periods with a named reanalysis fallback")
        if "quantileMap" in p:
            out.append("rain-source periods with a quantile map")
        if "gaugeInChirps" in p and not isinstance(p["gaugeInChirps"], bool):
            out.append("rain-source periods the API would refuse (gaugeInChirps not a boolean)")
        elif p.get("gaugeInChirps"):
            out.append("rain-source periods whose gauge reports to CHIRPS")
        f = p.get("factors")
        a, b = _iso_day(p.get("start")), _iso_day(p.get("end"))
        reason = p.get("reason")
        if f != "fit" and not rain_source_provenance_ok(p.get("provenance")):
            out.append("rain-source periods the API would refuse (provenance)")
        ok = (
            p.get("series") == RAIN_SOURCE_SERIES
            and a is not None and b is not None and a <= b
            and isinstance(reason, str) and 1 <= len(reason.strip()) <= 500
            and (f == "fit" or (
                isinstance(f, list) and len(f) == 12
                and all(isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x) and FACTOR_MIN <= x <= FACTOR_MAX for x in f)
            ))
            and (dropped or not any(a <= b2 and a2 <= b for a2, b2 in spans))
        )
        if not ok:
            out.append("rain-source periods the API would refuse")
        elif not dropped:
            spans.append((a, b))
    if ((s.get("rainStations") or {}).get("catchment") or {}).get("stationId"):
        out.append("rain-source periods under the catchment's rainfall station")
    if any(isinstance(v, dict) and v.get("isCatchmentGauge") for v in (doc.get("stations") or {}).values()):
        out.append("rain-source periods with a rainfall station that is the catchment gauge")
    if doc.get("scenarioOps"):
        out.append("rain-source periods under a scenario op")
    alt = (doc.get("series") or {}).get(RAIN_SOURCE_SERIES) or {}
    if alt.get("seriesId") and (s.get("rainStations") or {}).get("unreliable"):
        out.append("rain-source periods with unreliable periods on the alternative gauge")
    return out


def rain_source_kept(settings: dict) -> list[dict]:
    """The periods of `settings.rainSource` a run keeps (§2.4e): a fitted
    period that also carries a `provenance` (null included: the key is
    there) is dropped with a warning, and its days run as if it weren't
    listed. Every other list `unsupported()` lets through is kept whole."""
    return [p for p in settings.get("rainSource") or [] if not (p["factors"] == "fit" and "provenance" in p)]


def rain_source_periods(settings: dict) -> list[tuple[int, int, list]]:
    """`settings.rainSource` (§2.4e) as (first day, last day, factors by
    calendar month, index 1–12): the period is inclusive and its 12 fixed
    factors are listed Oct … Sep."""
    out = []
    for p in rain_source_kept(settings):
        f = p["factors"]
        if f == "fit":
            # Fitted in prepare_rain, which fills this list (index 1..12) once the trusted days are known.
            out.append((iso_to_ord(p["start"]), iso_to_ord(p["end"]), [None] * 13))
            continue
        by_month = [None] + [float(f[(m - 10) % 12]) for m in range(1, 13)]
        out.append((iso_to_ord(p["start"]), iso_to_ord(p["end"]), by_month))
    return out


def prepare_rain(settings: dict, series: dict) -> dict:
    """Rain final per day for any ordinal, plus the run window. Returns a dict
    with `final(o)` (None = no value), `source(o)`, `chirps_factor`, and the
    first / last usable rain days."""
    c = Series(series.get("rain_catchment_mm"))
    h = Series(series.get("rain_chirps_mm"))
    # §2.4b *Where it applies*: a negative CHIRPS value (-9999, the product's no-data code) is not a reading.
    h.values = [v if valid(v) else None for v in h.values]
    fc = Series(series.get("rain_forecast_mm"))
    zr = settings["zeroRainRuns"]
    mode = zr.get("mode", "missing")
    acc_mode = zr.get("accumulationMode", "spread")
    bias_on = settings["chirpsBiasCorrection"] == "monthly"

    # §2.4e: over a rain-source period the day's rain is the alternative series × the period's factor for the
    # calendar month; the primary reading there is never used.
    alt = Series(series.get(RAIN_SOURCE_SERIES))
    periods = rain_source_periods(settings)
    period_of: dict[int, list] = {}
    for a_, b_, fm_ in periods:
        for o in range(a_, b_ + 1):
            period_of[o] = fm_
    replaced = set(period_of)

    flagged = flagged_zero_runs(c, int(settings["dataQuality"].get("zeroRunMinWetDays", 60)))
    # §2.4e: the zero-run handling doesn't claim a day inside a period (the checks read the record as stored).
    flagged_days = {o for r in flagged for o in r} - replaced
    missing_days = days_of(zr.get("missing"))
    keep_dry = days_of(zr.get("keepDry"))
    # §2.4e: the fits judge the low-vs-CHIRPS years without the replaced days.
    c_trusted = c
    if replaced and c:
        c_trusted = Series({"startDate": ord_to_iso(c.start), "values": [None if (c.start + i) in replaced else v for i, v in enumerate(c.values)]})
    low_years = low_vs_chirps_years(c_trusted, h)

    kept_dry = flagged_days & keep_dry if mode == "missing" else set()
    flagged_out = flagged_days - kept_dry  # left out of the fit, day by day
    # §2.4c (engine ≥ 1.81.0): in 'missing' mode a flagged day whose stored
    # CHIRPS reads a value (finite, ≥ 0) at or below the threshold keeps the
    # gauge's 0. It stays out of the factor fit like any flagged day.
    threshold = zr.get("fillAboveChirpsMm")
    if threshold is None:
        threshold = 2
    chirps_dry = (
        {o for o in flagged_days - kept_dry if valid(h.get(o)) and h.get(o) <= threshold}
        if mode == "missing"
        else set()
    )
    # §2.4e *Left out of every fit*: a period's primary days are replaced, so no fit reads them.
    base_left_out = flagged_out | missing_days | replaced
    ranges = fit_ranges(settings)
    # §2.4b *Keep-dry guard*: kept-dry days count in the fit as confirmed readings, unless CHIRPS (at whole-record
    # factors fitted without any flagged-run day) contradicts them: then their water years stay out of it whole. The
    # days still run dry. A listed missing day isn't kept dry (§2.4c rule 2), and each fit judges with the days it
    # leaves out for accumulations gone from the sum and the factors: a listed window's days are spread, not kept dry.
    def doubted(out_days: set[int]) -> set[int]:
        kept = kept_dry - missing_days - out_days
        return doubted_keep_dry_years(flagged, kept, c, h, fit_chirps_factors(c, h, base_left_out | flagged_days | out_days, low_years), bias_on)

    fit_out_years = low_years | doubted(set())
    det_factors = fit_chirps_factors(c, h, base_left_out, fit_out_years, ranges)
    # §2.4e: an accumulation window overlapping a period is dropped as if the period were listed missing.
    blocked = missing_days | (keep_dry if mode == "missing" else set()) | replaced
    # §2.4d (engine ≥ 1.84.0, issue #523 A2, provisional): a flagged zero day
    # set aside as missing (CHIRPS-dry ones included) reads as blank for the
    # detection, as a listed missing day does; a zero §2.4c trusts ends a run.
    flagged_blank = (flagged_days - kept_dry) if mode == "missing" else set()
    all_windows, all_outage_readings = detect_accumulations(c, h, det_factors, blocked, replaced | missing_days | flagged_blank)
    # §2.4d `keepReadings`: a detection whose reading day is inside a kept period (a window's reading, or a reading
    # set aside after an outage) is confirmed as one day's rain. It stays as recorded in either accumulation mode:
    # no window is spread and no day set aside for it, so its blank days are filled as any blank day is; and it
    # counts in the §2.4b fit and in a §2.4e fitted period's catchment side.
    kept_readings = days_of(zr.get("keepReadings"))
    windows = [w for w in all_windows if w["reading"] not in kept_readings]
    outage_readings = [r for r in all_outage_readings if r not in kept_readings]
    kept_count = len(all_windows) + len(all_outage_readings) - len(windows) - len(outage_readings)
    # §2.4d `addAccumulations`: a listed window wins over a detection it overlaps (a reading set aside after an outage
    # is a window of its own day), one confirmed under `keepReadings` included: that list names detections only.
    # A keep-dry period drops detections, not listed windows.
    listed, listed_skipped = listed_accumulations(zr.get("addAccumulations"), c, missing_days | replaced)
    listed_days = {o for w in listed for o in w["days"]}
    windows = [w for w in windows if not listed_days.intersection(w["days"])] + listed
    outage_readings = [r for r in outage_readings if r not in listed_days]
    window_days = {o for w in windows for o in w["days"]}
    # A reading after an outage is left out of the fit in either mode; in
    # 'spread' mode its day is set aside (CHIRPS, then forecast, fill it).
    fit_window_days = window_days | set(outage_readings)
    doubted_years = doubted(fit_window_days)
    fit_out_years = low_years | doubted_years
    factors = fit_chirps_factors(c, h, base_left_out | fit_window_days, fit_out_years, ranges)

    # §2.4e 'fit': the catchment side reads the days the §2.4b fit trusts (outside every period, off the listed
    # missing days, the flagged zero runs not kept dry and the accumulation windows but a reading kept under
    # `keepReadings`, outside the low-vs-CHIRPS years).
    fitted_months = unfitted_months = 0
    for p_, (_, _, fm_) in zip(rain_source_kept(settings), periods):
        if p_["factors"] == "fit":
            fm_[:] = fit_rain_source_factors(p_, c, alt, Series(series.get(p_["fitReference"]["series"])), base_left_out | fit_window_days, low_years)
            fitted_months += sum(1 for x in fm_[1:] if x is not None)
            unfitted_months += sum(1 for x in fm_[1:] if x is None)

    set_aside = ((flagged_days - kept_dry - chirps_dry) if mode == "missing" else set()) | missing_days
    if acc_mode != "asRecorded":
        # A window's total covers its days; run as recorded, a listed window's flagged zeros are filled as any are.
        set_aside -= window_days - missing_days
        set_aside |= set(outage_readings)

    spread: dict[int, float] = {}
    if acc_mode == "spread":
        for w in windows:
            vals = {}
            for o in w["days"][:-1]:
                v = corrected_chirps(h, factors, o, bias_on)
                vals[o] = 0.0 if v is None else v
            vr = corrected_chirps(h, factors, w["reading"], bias_on)
            total_ch = sum(vals.values()) + (0.0 if vr is None else vr)
            if total_ch > 0:
                acc = 0.0
                for o in w["days"][:-1]:
                    spread[o] = w["total"] * vals[o] / total_ch
                    acc += spread[o]
                spread[w["reading"]] = w["total"] - acc
            else:
                for o in w["days"][:-1]:
                    spread[o] = 0.0
                spread[w["reading"]] = w["total"]

    def pick(o: int):
        fm = period_of.get(o)
        if fm is not None:
            # A negative value is no reading of the alternative series: the day falls through (probe `rain-source-periods`).
            v = alt.get(o)
            if v is not None and v >= 0 and fm[cal_month(o)] is not None:
                return v * fm[cal_month(o)], 1
        elif o in spread:
            return spread[o], 0
        elif o not in set_aside:
            v = c.get(o)
            if v is not None:
                return v, 0
        v = corrected_chirps(h, factors, o, bias_on)
        if v is not None:
            return v, 2
        v = fc.get(o)
        if v is not None:
            return v, 4
        return None, None

    # Coverage of the listed fit ranges: CHIRPS days of the record in a water year no range holds (they take the
    # nearest range's factors).
    outside = 0
    if ranges is not None and h:
        outside = sum(
            1 for i, v in enumerate(h.values)
            if v is not None and not any(a <= water_year(h.start + i) <= b for a, b in ranges)
        )

    # §2.1: the run follows the rain record: the first (last) day with rain
    # the model can use: a catchment reading (set aside or not), CHIRPS or
    # forecast rain. §2.4e: the gauge's reading inside a rain-source period
    # is never used, so it doesn't hold the window (dense seed 144).
    cands = []
    for s in (c, h, fc):
        firsts = [s.start + i for i, v in enumerate(s.values) if v is not None and math.isfinite(v) and not (s is c and (s.start + i) in replaced)]
        if firsts:
            cands.append((firsts[0], firsts[-1]))
    # §2.4e: the window extends to the alternative series' first and last reading inside a period (a value below 0
    # is no reading of it).
    inside = [alt.start + i for i, v in enumerate(alt.values) if (alt.start + i) in replaced and v is not None and math.isfinite(v) and v >= 0]
    # A day in a month without a fitted factor falls through (§2.4e), so it is no rain the run can use (§2.1).
    inside = [o for o in inside if o not in period_of or period_of[o][cal_month(o)] is not None]
    if inside:
        cands.append((inside[0], inside[-1]))
    first = min(a for a, _ in cands) if cands else None
    last = max(b for _, b in cands) if cands else None
    diag = {
        "zero_run_days_set_aside": len(set_aside - missing_days - set(outage_readings)),
        "zero_run_days_kept_dry_by_chirps": len(chirps_dry),
        "accumulation_windows": len(windows),
        "accumulation_readings_set_aside": len(outage_readings),
        # §2.4d `keepReadings`: detections (windows and readings after an outage) kept as one day's rain.
        "accumulation_readings_kept": kept_count,
        # §2.4d `addAccumulations`: listed windows taken, and skipped.
        "accumulations_listed": len(listed),
        "accumulations_listed_skipped": listed_skipped,
        # §2.4c `keepDry`: flagged days kept dry, and the water years the guard (§2.4b) took out of the fit.
        "keep_dry_days": len(kept_dry - missing_days),
        "keep_dry_doubted_years": len(doubted_years),
        "low_vs_chirps_years": len(low_years),
        "chirps_fit_ranges": len(ranges) if ranges is not None and h else 0,
        "chirps_fit_range_pooled_months": getattr(factors, "pooled_months", 0),
        "chirps_fit_range_record_months": getattr(factors, "record_months", 0),
        "chirps_fit_outside_range_days": outside,
        # §2.4e: periods, the days of the alternative series inside one, and the period days it lacks.
        "rain_source_periods": len(periods),
        "rain_source_series_days": len(inside),
        "rain_source_gap_days": len(replaced) - len(inside),
        # §2.4e 'fit': months of fitted periods with a factor, and without one.
        "rain_source_fitted_months": fitted_months,
        "rain_source_unfitted_months": unfitted_months,
    }
    return {
        "diag": diag,
        "pick": pick,
        "factors": factors if bias_on else factors.off(),
        "fit_factors": factors,
        # The days §2.4b leaves out for accumulations: window days and readings set aside after an outage.
        "fit_window_days": fit_window_days,
        "first": first,
        "last": last,
        "chirps": h,
        "bias_on": bias_on,
        # §2.4e: the days inside a rain-source period.
        "replaced": replaced,
    }


# --------------------------------------------------------------------------
# GR4J (docs/model.md §2.4a)
# --------------------------------------------------------------------------


def uh_ordinates(x4: float):
    def sh1(t):
        if t <= 0:
            return 0.0
        if t < x4:
            return (t / x4) ** 2.5
        return 1.0

    def sh2(t):
        if t <= 0:
            return 0.0
        if t <= x4:
            return 0.5 * (t / x4) ** 2.5
        if t < 2 * x4:
            return 1 - 0.5 * (2 - t / x4) ** 2.5
        return 1.0

    n1 = math.ceil(x4)
    n2 = math.ceil(2 * x4)
    return [sh1(j) - sh1(j - 1) for j in range(1, n1 + 1)], [sh2(j) - sh2(j - 1) for j in range(1, n2 + 1)]


class Gr4j:
    def __init__(self, x1, x2, x3, x4):
        self.x1, self.x2, self.x3, self.x4 = x1, x2, x3, x4
        self.uh1, self.uh2 = uh_ordinates(x4)
        self.s = 0.5 * x1
        self.r = 0.5 * x3
        self.q1 = [0.0] * len(self.uh1)
        self.q2 = [0.0] * len(self.uh2)

    def step(self, p: float, e: float):
        x1, x2, x3 = self.x1, self.x2, self.x3
        if p >= e:
            pn, en = p - e, 0.0
        else:
            pn, en = 0.0, e - p
        s = self.s
        ps = es = 0.0
        if pn > 0:
            tw = math.tanh(pn / x1)
            ps = x1 * (1 - (s / x1) ** 2) * tw / (1 + (s / x1) * tw)
        if en > 0:
            tw = math.tanh(en / x1)
            es = s * (2 - s / x1) * tw / (1 + (1 - s / x1) * tw)
        s = s - es + ps
        perc = s * (1 - (1 + (4 * s / (9 * x1)) ** 4) ** -0.25)
        s -= perc
        pr = perc + (pn - ps)

        def route(queue, ords, inflow):
            n = len(ords)
            new = [0.0] * n
            for k in range(n - 1):
                new[k] = queue[k + 1] + ords[k] * inflow
            new[n - 1] = ords[n - 1] * inflow
            return new

        self.q1 = route(self.q1, self.uh1, 0.9 * pr)
        self.q2 = route(self.q2, self.uh2, 0.1 * pr)
        q9 = self.q1[0]
        q1 = self.q2[0]
        self.q1[0] = 0.0
        self.q2[0] = 0.0
        f = x2 * (self.r / x3) ** 3.5 if x2 != 0 else 0.0
        r_before = self.r
        r = max(0.0, self.r + q9 + f)
        applied = r - r_before - q9
        qr = r * (1 - (1 + (r / x3) ** 4) ** -0.25)
        r -= qr
        qd = max(0.0, q1 + f)
        self.s = s
        self.r = r
        aet = min(p, e) + es
        # The exchange left after the two clips (§2.4a "Fluxes recorded").
        return {"q": qr + qd, "aet": aet, "exchange": applied + (qd - q1)}

    def uh_store(self) -> float:
        return sum(self.q1) + sum(self.q2)


# --------------------------------------------------------------------------
# Network helpers
# --------------------------------------------------------------------------


# §2.10n: the bounds calibration searches (GR4J_PARAMS min/max), which a zone's X1–X4 must lie inside.
GR4J_BOUNDS = {"x1": (10, 3000), "x2": (-5, 3), "x3": (1, 1000), "x4": (0.5, 10)}


def location_params(settings: dict, nodes: list[dict], units: list[dict]) -> dict[str, dict]:
    """§2.10n (engine 1.110.0, issue #659; zones from 1.106.0, issue #555),
    from the docs: each land unit in a gauge location's group -> that
    location's X1–X4 (the row's gr4j inside the bounds, else the catchment's).
    A unit on the outlet's location or on settings.gr4j is not in the result
    (it runs on the catchment's gr4j).

    The locations: the outlet when calibrateAtOutlet is true, and each ticked
    row (first of a gauge) whose node is a gauge inside the network (not the
    outlet). Settings without a boolean calibrateAtOutlet are from before
    1.110.0: an inner-gauge site G becomes G's ticked row on the catchment's
    X1–X4, every ticked row at or below G is unticked, the outlet is not a
    location, the rest rule is 'headline' and G the headline; any other site
    (the outlet, or a stale one) makes the outlet a location. With no gauge
    location every unit runs on gr4j.

    A unit's group: its unitParamsFrom target when that is a location (the
    outlet's node id for the outlet); else the first location on its path
    downstream; else the rest rule (calibrationRest, absent = 'headline'):
    'nearest', walking its path down, at the first node with a location
    upstream (or at) it, the one fewest hops up, then name, then id;
    'headline', the headline (the calibrationSiteNodeId pointer when it is a
    location, else the outlet when ticked, else the gauge location with the
    most land-unit area above it, then name, then id); 'default', gr4j.
    Per unit only: the caller asks only then."""
    by_id = {n["id"]: n for n in nodes}
    g = settings["gr4j"]
    outlet = next((n["id"] for n in nodes if n.get("downstreamNodeId") is None), None)

    def down(i):
        out, seen = [], set()
        while i is not None and i not in seen:
            seen.add(i)
            out.append(i)
            i = (by_id.get(i) or {}).get("downstreamNodeId")
        return out

    def inner_gauge(i):
        n = by_id.get(i)
        return n is not None and n["kind"] == "gauge" and n.get("downstreamNodeId") is not None

    raw = settings.get("calibrationZones")
    rows = [dict(z) for z in raw if isinstance(z, dict) and isinstance(z.get("nodeId"), str)] if isinstance(raw, list) else []
    first: list[dict] = []
    seen_rows: set = set()
    for z in rows:
        if z["nodeId"] not in seen_rows:
            seen_rows.add(z["nodeId"])
            first.append(z)
    rows = first
    at_outlet = settings.get("calibrateAtOutlet")
    pointer = settings.get("calibrationSiteNodeId")
    rest = settings.get("calibrationRest")
    if not isinstance(at_outlet, bool):
        # Settings from before calibration locations.
        rest = "headline"
        if isinstance(pointer, str) and inner_gauge(pointer):
            below = set(down(pointer))
            rows = [({**z, "enabled": False} if z.get("enabled") is True and z["nodeId"] in below else z) for z in rows if z["nodeId"] != pointer]
            rows.append({"nodeId": pointer, "enabled": True, "gr4j": {k: g[k] for k in GR4J_BOUNDS}})
            at_outlet = False
        else:
            pointer = None
            at_outlet = True
    if rest not in ("nearest", "headline", "default"):
        rest = "headline"
    if outlet is None:
        at_outlet = False

    params: dict[str, dict] = {}
    for z in rows:
        if z.get("enabled") is not True or not inner_gauge(z["nodeId"]):
            continue
        p = z.get("gr4j")
        ok = isinstance(p, dict) and all(isinstance(p.get(k), (int, float)) and lo <= p[k] <= hi for k, (lo, hi) in GR4J_BOUNDS.items())
        params[z["nodeId"]] = {k: p[k] for k in GR4J_BOUNDS} if ok else g
    if not params:
        return {}
    OUT = "\0outlet"
    locs = list(params) + ([OUT] if at_outlet else [])
    node_of = lambda k: outlet if k == OUT else k
    name_of = lambda k: by_id[node_of(k)]["name"]
    land = sorted((u for u in units), key=lambda u: u["id"])

    def area_above(i):
        return sum(float(u["areaKm2"]) for u in land if i in down(u["id"]))

    if pointer in params:
        headline = pointer
    elif at_outlet:
        headline = OUT
    else:
        headline = sorted(params, key=lambda k: (-area_above(k), name_of(k), k))[0]

    def own(u):
        # The unit itself counts (an outlet that is a farm is its own outlet location).
        for i in down(u):
            if i in params:
                return i
            if at_outlet and i == outlet:
                return OUT
        return None

    def nearest(u):
        for x in down(u):
            best = None
            for k in locs:
                path = down(node_of(k))
                if x in path:
                    key = (path.index(x), name_of(k), node_of(k))
                    if best is None or key < best[0]:
                        best = (key, k)
            if best:
                return best[1]
        return None

    assign = settings.get("unitParamsFrom") if isinstance(settings.get("unitParamsFrom"), dict) else {}
    out: dict[str, dict] = {}
    for u in land:
        t = assign.get(u["id"])
        if isinstance(t, str) and t in params:
            group = t
        elif isinstance(t, str) and at_outlet and t == outlet:
            group = OUT
        else:
            group = own(u["id"])
            if group is None:
                group = headline if rest == "headline" else nearest(u["id"]) if rest == "nearest" else None
        if group is not None and group != OUT:
            out[u["id"]] = params[group]
    return out


def topo_order(nodes: list[dict]) -> list[dict]:
    by_id = {n["id"]: n for n in nodes}
    ups: dict[str, list[str]] = {n["id"]: [] for n in nodes}
    for n in nodes:
        d = n.get("downstreamNodeId")
        if d is not None:
            ups[d].append(n["id"])
    order: list[dict] = []
    seen: set[str] = set()

    def visit(i):
        if i in seen:
            return
        seen.add(i)
        for u in sorted(ups[i]):
            visit(u)
        order.append(by_id[i])

    for n in sorted(nodes, key=lambda n: n["id"]):
        if n.get("downstreamNodeId") is None:
            visit(n["id"])
    return order


# model.md §2.3: the SABI 2021 systems a model without its own table runs on (engine DEFAULT_IRRIGATION_SYSTEMS).
DEFAULT_SYSTEMS = {"drip": 0.9, "micro": 0.82, "pivot": 0.85, "sprinkler": 0.8, "movable": 0.75, "surface": 0.7}


def apan_units_of(settings: dict, nodes: list[dict]) -> tuple[dict[str, list[float]], list[float]] | None:
    """§2.3b (engine >= 1.117.0): under settings.apanBasis "units", each land unit's own 12-month A-pan row from
    settings.apanUnits, kept to the model's land units (a farm with an area above 0), and the catchment row, the
    covered units' rows area-weighted in node-id order (a month every row agrees on is that value exactly). None
    under the catchment row, with no rows stored, unusable rows, or none covering a land unit."""
    if settings.get("apanBasis") != "units":
        return None
    au = settings.get("apanUnits")
    if not isinstance(au, dict) or not isinstance(au.get("units"), dict) or not au["units"]:
        return None
    for row in au["units"].values():
        if not isinstance(row, list) or len(row) != 12 or any(not isinstance(v, (int, float)) or v < 0 for v in row):
            return None
    land = sorted((x for x in nodes if x["kind"] == "farm" and (x.get("areaKm2") or 0) > 0 and x["id"] in au["units"]), key=lambda x: x["id"])
    if not land:
        return None
    rows = {x["id"]: [float(v) for v in au["units"][x["id"]]] for x in land}
    areas = [float(x["areaKm2"]) for x in land]
    total = sum(areas)
    catchment = []
    for m in range(12):
        first = rows[land[0]["id"]][m]
        if all(rows[x["id"]][m] == first for x in land):
            catchment.append(first)
            continue
        acc = 0.0
        for x, a in zip(land, areas):
            acc += rows[x["id"]][m] * a
        catchment.append(acc / total)
    return rows, catchment


def farm_efficiency(node: dict, rows: list[tuple[dict, float, dict]], apan: list[float], systems: dict[str, float]) -> float:
    """§2.3 item 6: the harmonic mean of the plantings' efficiencies weighted by
    their annual gross requirement at the monthly A-pan. A planting's efficiency
    (engine >= 1.72.0) is its own system on the unit's, else its crop's default
    system's (`systems`, the model's table by id), else the crop's own (before
    1.72.0), else the unit's."""
    e_f = node["irrigationEfficiency"]

    def valid(e):
        return e if isinstance(e, (int, float)) and 0 < e <= 1 else None

    def own(crop, planting):
        # The planting's system, then the crop's: one the table lacks is skipped for the next.
        for sid in (planting.get("irrigationSystemId"), crop.get("irrigationSystemId")):
            if sid is not None and valid(systems.get(sid)) is not None:
                return systems[sid]
        return valid(crop.get("irrigationEfficiency"))

    if not any(own(c, p) is not None for c, a, p in rows if a > 0):
        return e_f
    ws = []
    for crop, area, _ in rows:
        ws.append(area * sum(max(0.0, crop["cropFactor"][m]) * max(0.0, apan[m]) for m in range(12)))
    if sum(ws) == 0:
        ws = [area * sum(max(0.0, crop["cropFactor"][m]) for m in range(12)) for crop, area, _ in rows]
    num = 0.0
    den = 0.0
    for (crop, area, planting), w in zip(rows, ws):
        e = own(crop, planting) or e_f
        num += w
        den += w / e
    return num / den if den > 0 else e_f


# --------------------------------------------------------------------------
# The run
# --------------------------------------------------------------------------


# §2.5a: each land-cover class's reductions at full cover, (mar, lowFlow).
LAND_COVER_CLASSES = {
    "eucalyptus": (0.75, 0.9),
    "pine": (0.4, 0.55),
    "invasive": (0.5, 0.6),
    "invasiveRiparian": (0.75, 0.9),
    "other": (0.0, 0.0),
}


def unsupported(doc: dict) -> list[str]:
    """What an input uses beyond phases 1 and 2a (verify/README.md § Phase 2b)."""
    s = doc.get("settings", {}) or {}
    out = []
    if s.get("chirpsQuantileMap"):
        out.append("CHIRPS quantile map")
    if s.get("rainSource"):
        out.extend(rain_source_unsupported(doc))
    if s.get("gapRain"):
        out.append("gap-filling rain products")
    # api.md (settings.unitRain): a gauge MAP needs its source, 1–600 characters. The API refuses one without it and
    # runModel drops the per-unit rain setting with a warning, which model.py doesn't model.
    ur_ = s.get("unitRain")
    if isinstance(ur_, dict) and ur_.get("gaugeMapMm") is not None:
        src_ = ur_.get("gaugeMapSource")
        if not (isinstance(src_, str) and src_.strip() and len(src_) <= 600):
            out.append("a gauge MAP without its source (unitRain.gaugeMapMm without gaugeMapSource)")
    if s.get("arealRain"):
        out.append("areal rainfall correction")
    if s.get("ewrRules"):
        out.append("Reserve rule tables")
    zr = s.get("zeroRainRuns") or {}
    # The dated lists (§2.4c–d) are modelled (prepare_rain); a list of any other shape is refused by its name.
    for k, name in (("keepDry", "keep-dry periods"), ("missing", "missing periods"), ("keepReadings", "kept readings"), ("addAccumulations", "listed accumulations")):
        if k in zr and not dated_periods_ok(zr[k]):
            out.append(f"{name} that aren't a list of periods (a water year, or a start and an end, each with a reason)")
        elif k == "addAccumulations" and zr.get(k):
            # §2.4d spreads a window's recorded total; it doesn't say what a run does with a window that has none.
            g = Series((doc.get("series") or {}).get("rain_catchment_mm"))
            if any(not any(valid(g.get(o)) for o in period_days(p)) for p in zr[k]):
                out.append("listed accumulations with no catchment reading in them")
    dq = s.get("dataQuality") or {}
    for k in ("zeroRunRule", "zeroRunChirpsCheck", "lowVsChirpsRatio", "lowVsChirpsBaseline", "lowVsChirpsMinimum"):
        if k in dq and dq[k] not in (None, "wetDays", False, 0.5, "record", "fixed"):
            out.append("non-default data-quality limits")
    if any(op.get("op") != "climate.delta" for op in doc.get("scenarioOps") or []):
        out.append("scenario ops other than climate.delta")
    if s.get("damStorageReset"):
        out.append("dam storage reset (outlook only)")
    # The seasonal outlook's engine-only per-unit inputs (§2.4h, §2.15): with forecast mode, outside verify/.
    if any(k.startswith("rain_forecast_mm@") for k in (doc.get("series") or {})) or (s.get("unitRain") or {}).get("pinned"):
        out.append("per-unit outlook forcing (rain_forecast_mm@<unit>, unitRain.pinned)")
    # The uncertainty ensemble's engine-only pinned reference factors (§2.4h): outside verify/ with the ensemble.
    if ((s.get("unitRain") or {}).get("reference") or {}).get("pinnedFactors"):
        out.append("pinned reference factors (unitRain.reference.pinnedFactors)")
    # Pinned station pairing factors are engine-only too (a snapshot, an outlook member, the ensemble), §2.4i.
    if (s.get("rainStations") or {}).get("pinnedFactors"):
        out.append("pinned station pairing factors (rainStations.pinnedFactors)")
    return sorted(set(out))


# --------------------------------------------------------------------------
# Drought restrictions (docs/model.md §2.7i)
# --------------------------------------------------------------------------

DEMAND_PARTS = ("crops", "domestic", "municipal", "industrial", "livestock", "irrigation", "external", "other")


def _month_day_ok(s) -> bool:
    if not isinstance(s, str) or len(s) != 5 or s[2] != "-" or s == "02-29":
        return False
    try:
        _dt.date(2001, int(s[:2]), int(s[3:]))
    except ValueError:
        return False
    return True


def _share(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def drought_rule_breaks_table(raw) -> bool:
    """§2.7i: a rule that breaks the field table isn't applied at all (the run warns), as against an id that
    doesn't fit the network, which is left out. Settled from runModel (probes `drought-rule-*`)."""
    rev = raw.get("reviewDates") or []
    lift = raw.get("liftDates") or []
    if not 1 <= len(rev) <= 12 or len(lift) > 12:
        return True
    if not all(_month_day_ok(x) for x in rev + lift) or len(set(rev)) < len(rev) or len(set(lift)) < len(lift):
        return True
    if set(rev) & set(lift):
        return True
    levels = raw.get("levels") or []
    if not 1 <= len(levels) <= 6:
        return True
    prev_b, prev_c = None, {}
    for L in levels:
        b = L.get("belowPct")
        if not _share(b) or not 0 < b <= 1 or (prev_b is not None and not b < prev_b):
            return True
        cuts = L.get("cuts") or {}
        if any(k not in DEMAND_PARTS or not _share(v) or not 0 <= v <= 1 for k, v in cuts.items()):
            return True
        if any(cuts.get(k, 0.0) < v for k, v in prev_c.items()):
            return True
        prev_b, prev_c = b, cuts
    basis = raw.get("basis") or "total"
    if basis not in ("total", "dams", "own"):
        return True
    dams = raw.get("damNodeIds")
    if basis == "dams":
        if not dams or len(set(dams)) < len(dams):
            return True
    elif dams is not None:
        return True
    nodes = raw.get("nodeIds")
    if nodes is not None and (not nodes or len(set(nodes)) < len(nodes)):
        return True
    return False


def drought_rule(raw, farms: list[dict], users: list[dict], by_id: dict, cap0: dict):
    """settings.droughtRestriction as the run reads it, or None when it isn't applied (absent, breaking its
    table, or no unit left)."""
    if not raw or drought_rule_breaks_table(raw):
        return None
    levels = []
    for L in raw.get("levels") or []:
        cuts = {k: float(v) for k, v in (L.get("cuts") or {}).items() if k in DEMAND_PARTS and isinstance(v, (int, float))}
        levels.append({"belowPct": float(L["belowPct"]), "cuts": cuts})
    farm_ids = {f["id"] for f in farms}
    if raw.get("nodeIds") is not None:
        units = sorted({x for x in raw["nodeIds"] if x in farm_ids})
    else:
        units = sorted(farm_ids)
    if not units:
        return None
    basis = raw.get("basis") or "total"
    if basis == "dams":
        dams = sorted({x for x in raw.get("damNodeIds") or [] if x in farm_ids and cap0[x] > 0})
    else:
        dams = sorted(f for f in farm_ids if cap0[f] > 0)
    pct = {}
    for u in users:
        v = u.get("userRestrictionPct")
        if u.get("userPriority", "senior") != "junior" and isinstance(v, (int, float)) and v > 0:
            pct[u["id"]] = float(v)
    parts = sorted({p for L in levels for p, v in L["cuts"].items() if v > 0})
    return {
        "levels": levels, "basis": basis, "units": units, "dams": dams, "users": pct, "parts": parts,
        "theta": levels[0]["belowPct"] if levels else 1.0,
        "reviews": set(raw.get("reviewDates") or []), "lifts": set(raw.get("liftDates") or []),
    }


def _month_day(o: int) -> str:
    d = _dt.date.fromordinal(o)
    return f"{d.month:02d}-{d.day:02d}"


def drought_day_kind(dr: dict, o: int, first: bool):
    """'review', 'lift' or None (hold). A fresh run's first day reviews when the latest date before it is a review."""
    md = _month_day(o)
    if md in dr["lifts"]:
        return "lift"
    if md in dr["reviews"]:
        return "review"
    if first:
        for k in range(1, 367):
            md = _month_day(o - k)
            if md in dr["lifts"]:
                return None
            if md in dr["reviews"]:
                return "review"
    return None


def drought_share_level(dr: dict, ids, storage: dict, by_id: dict) -> int:
    """The deepest level whose belowPct the share Σ Q_start ÷ Σ capacity (dams with capacity today) is below."""
    num = den = 0.0
    for d in sorted(ids):
        c = by_id[d]["damCapacityM3"]
        if c > 0:
            num += storage[d]
            den += c
    if not den > 0:
        return 0
    share = num / den
    lv = 0
    for k, L in enumerate(dr["levels"]):
        if share < L["belowPct"]:
            lv = k + 1
    return lv


# --------------------------------------------------------------------------
# Future climate: the climate.delta scenario op (docs/model.md §2.17)
# --------------------------------------------------------------------------

# The days each calendar month (January first) weighs in the annual rain factor.
CLIMATE_MONTH_DAYS = [31, 28.25, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
MAP_MAX_MM = 12000


def _climate_reading(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) and v >= 0


def _climate_scale_series(sr: dict, f: list[float]) -> dict:
    o0 = iso_to_ord(sr["startDate"])
    vals = [v * f[cal_month(o0 + t) - 1] if _climate_reading(v) else v for t, v in enumerate(sr["values"])]
    return {"startDate": sr["startDate"], "values": vals}


def climate_annual_factor(series: dict, f: list[float]) -> float:
    """§2.17: F = sum(w_m f_m) / sum(w_m), w_m the catchment rain record's mean
    daily reading in calendar month m times its days, or the days alone."""
    if all(x == 1 for x in f):
        return 1.0
    w = list(CLIMATE_MONTH_DAYS)
    for key in ("rain_catchment_mm", "rain_chirps_mm"):
        sr = series.get(key)
        if not sr or not any(_climate_reading(v) and v > 0 for v in sr["values"]):
            continue
        tot = [0.0] * 12
        cnt = [0] * 12
        o0 = iso_to_ord(sr["startDate"])
        for t, v in enumerate(sr["values"]):
            if _climate_reading(v):
                m = cal_month(o0 + t) - 1
                tot[m] += v
                cnt[m] += 1
        w = [tot[m] / cnt[m] * CLIMATE_MONTH_DAYS[m] if cnt[m] else 0.0 for m in range(12)]
        break
    return sum(w[m] * f[m] for m in range(12)) / sum(w)


def apply_climate_delta(doc: dict, op: dict) -> dict:
    """The op as §2.17 states it: every rain_ series by the rain factors, the daily
    A-pan and reference ET by the evaporation factors, the A-pan row and a monthly
    PE row month by month (water-year month w takes calendar month (w + 9) % 12),
    and every MAP by the annual rain factor. A new document; doc is untouched."""
    rf = op["rainFactorByMonth"]
    ef = op["evapFactorByMonth"]
    for row in (rf, ef):
        if len(row) != 12 or not all(0.5 <= x <= 1.5 for x in row):
            raise Refused("climate.delta factors must be 12 values 0.5-1.5")
    doc = copy.deepcopy(doc)
    series = doc.get("series") or {}
    k = climate_annual_factor(series, rf)
    for key, sr in list(series.items()):
        if key.startswith("rain_"):
            series[key] = _climate_scale_series(sr, rf)
        elif key in ("evap_apan_mm", "evap_et0_mm"):
            series[key] = _climate_scale_series(sr, ef)
    s = doc.setdefault("settings", {})
    if isinstance(s.get("apanMm"), list) and len(s["apanMm"]) == 12:
        s["apanMm"] = [v * ef[(w + 9) % 12] for w, v in enumerate(s["apanMm"])]
    # Each unit's own A-pan (engine >= 1.117.0, §2.3b): every row by the same factors.
    au = s.get("apanUnits")
    if isinstance(au, dict) and isinstance(au.get("units"), dict):
        au["units"] = {nid: [v * ef[(w + 9) % 12] for w, v in enumerate(row)] for nid, row in au["units"].items()}
    pe = s.get("pe")
    if isinstance(pe, dict) and pe.get("kind") == "monthly":
        pe["mm"] = [v * ef[(w + 9) % 12] for w, v in enumerate(pe["mm"])]

    def scaled(v):
        return min(MAP_MAX_MM, v * k) if isinstance(v, (int, float)) and v > 0 else v

    if k != 1:
        for n in doc["model"]["nodes"]:
            if "mapMm" in n:
                n["mapMm"] = scaled(n["mapMm"])
        if isinstance(s.get("unitRain"), dict) and "gaugeMapMm" in s["unitRain"]:
            s["unitRain"]["gaugeMapMm"] = scaled(s["unitRain"]["gaugeMapMm"])
        if isinstance(s.get("rainStations"), dict) and "catchmentMapMm" in s["rainStations"]:
            s["rainStations"]["catchmentMapMm"] = scaled(s["rainStations"]["catchmentMapMm"])
        for st in (doc.get("stations") or {}).values():
            if isinstance(st, dict) and "mapMm" in st:
                st["mapMm"] = scaled(st["mapMm"])
    return doc


def apply_scenario_ops(doc: dict) -> dict:
    """verify/'s own field `scenarioOps`: the scenario ops this harness models
    (climate.delta only), applied in order before the run."""
    ops = doc.get("scenarioOps") or []
    for op in ops:
        if op.get("op") != "climate.delta":
            raise Refused(f"verify/ models no scenario op {op.get('op')}")
        doc = apply_climate_delta(doc, op)
    return {k: v for k, v in doc.items() if k != "scenarioOps"}


# --------------------------------------------------------------------------
# Runoff from each unit's own rain (docs/model.md §2.4h)
# --------------------------------------------------------------------------

# Issue #500 item 4 (operator, 2026-10-09): a unit's CHIRPS mean needs 10 complete years in the MAP period (was 5).
UNIT_MAP_MIN_YEARS = 10


def _clamp(f: float, diag: dict) -> float:
    c = min(FACTOR_MAX, max(FACTOR_MIN, f))
    if c != f:
        diag["unit_clamped"] += 1
    return c


def complete_years(hu: Series, weight) -> list[tuple[int, float]]:
    """The complete calendar years (every day a reading) of a unit's CHIRPS,
    each with its total of v × weight(o) (v itself without a weight), added
    up in date order."""
    if not hu:
        return []
    first = _dt.date.fromordinal(hu.start).year
    last = _dt.date.fromordinal(hu.end).year
    years: list[tuple[int, float]] = []
    for y in range(first, last + 1):
        a, b = _dt.date(y, 1, 1).toordinal(), _dt.date(y, 12, 31).toordinal()
        tot = 0.0
        ok = True
        for o in range(a, b + 1):
            v = hu.get(o)
            if not valid(v):
                ok = False
                break
            tot += v if weight is None else v * weight(o)
        if ok:
            years.append((y, tot))
    return years


def unit_chirps_mean(hu: Series, period: tuple[int, int], weight, diag: dict):
    """§2.4h: a unit's CHIRPS mean annual rain over the complete calendar
    years inside the MAP period; with fewer than UNIT_MAP_MIN_YEARS (10, issue
    #500 item 4) there, every complete year of the record; None with no
    complete year at all."""
    years = complete_years(hu, weight)
    if not years:
        return None
    inside = [(y, t) for y, t in years if _dt.date(y, 1, 1).toordinal() >= period[0] and _dt.date(y, 12, 31).toordinal() <= period[1]]
    use = inside if len(inside) >= UNIT_MAP_MIN_YEARS else years
    if use is years and len(inside) < UNIT_MAP_MIN_YEARS:
        diag["unit_map_all_years"] += 1
    mean = 0.0
    for _, t in use:
        mean += t
    return mean / len(use)


def unit_chirps_level(own_c: Series, map_mm, period, ref, fac, has_bias: bool, diag: dict, choice=None):
    """How a unit's CHIRPS reading v on day o is levelled (§2.4h rule 3 and
    *Reference gauge*, as decided on issue #500): a function (v, o) → rain,
    or None when the CHIRPS is unusable (item 7a: complete years averaging
    0 mm, so its chain skips this link).

    With a reference gauge (item 1a): v × f[month] × k_unit, k_unit =
    clamp(unit MAP ÷ the unit's mean annual (CHIRPS × f)), the mean as above;
    without a MAP, or with no complete year yet, the factors alone (k = 1).
    Without one: v × clamp(unit MAP ÷ the mean annual CHIRPS); without a MAP
    or a complete year, the catchment's §2.4b factors, else raw.

    The function's `kind` says what its level reaches, for a CHIRPS-GEFS
    forecast day (item 5): 'map' (a MAP factor, or f × k_unit) brings the
    unit to its MAP; 'shape' (the §2.4b factors, or f without k_unit) does
    not, so the MAP ratio still applies on top; 'raw' knows no level.

    `choice` is the unit's CHIRPS driver (§2.4h *CHIRPS as a unit's driver*,
    engine 1.114.0): 'raw' takes neither the reference nor the §2.4b factors
    (the MAP factor, else raw); 'bias' without a reference but with §2.4b
    factors and a MAP takes the §2.4b factor of the day × k_unit, k_unit =
    clamp(MAP ÷ the mean annual of CHIRPS × that factor), else the factors
    alone; otherwise as without a choice."""

    def kinded(fn, kind):
        fn.kind = kind
        return fn

    if choice == "raw":
        ref = None
        has_bias = False
    if ref is not None:
        f = ref[0]
        diag["unit_chirps_reference"] += 1
        mean = unit_chirps_mean(own_c, period, lambda o: f[cal_month(o)], diag)
        if mean is not None and not mean > 0:
            diag["unit_chirps_unusable"] += 1
            return None
        k = 1.0
        kind = "shape"
        if mean is not None and map_mm is not None:
            k = _clamp(map_mm / mean, diag)
            kind = "map"
            diag["unit_k_from_map"] += 1
        return kinded(lambda v, o, k=k: v * f[cal_month(o)] * k, kind)
    mean = unit_chirps_mean(own_c, period, None, diag)
    if mean is not None and not mean > 0:
        diag["unit_chirps_unusable"] += 1
        return None
    if choice == "bias" and has_bias and map_mm is not None:
        def fb(o):
            fm = fac.at(o)
            return fm if fm is not None else 1.0

        biased_mean = unit_chirps_mean(own_c, period, fb, diag)
        diag["unit_chirps_bias"] += 1
        if biased_mean is not None and biased_mean > 0:
            k = _clamp(map_mm / biased_mean, diag)
            diag["unit_choice_bias_k"] += 1
            return kinded(lambda v, o, k=k: v * fb(o) * k, "map")
        return kinded(lambda v, o: v * fb(o), "shape")
    if mean is not None and map_mm is not None:
        lev_f = _clamp(map_mm / mean, diag)
        return kinded(lambda v, o: v * lev_f, "map")
    if has_bias:
        diag["unit_chirps_bias"] += 1

        def biased(v, o):
            fm = fac.at(o)
            return v * fm if fm is not None else v

        return kinded(biased, "shape")
    return kinded(lambda v, o: v, "raw")


def unit_gauge_checked(settings: dict, series: dict, key: str, diag: dict | None, for_fit: bool = False):
    """A unit's own gauge after the catchment gauge's checks (issue #500
    item 6, engine 1.85.0), with the catchment's modes, fill threshold and
    data-quality limits: §2.4c's zero runs and §2.4d's accumulations. The
    dated lists (missing, keep-dry, kept readings, listed accumulations)
    name days of the catchment gauge's record, so they don't apply. The
    CHIRPS the checks compare with is the unit's own, else the catchment's.
    A negative value is a no-data code, so a blank (§2.4h rule 1). Returns
    o → the checked reading, None on a day the checks removed (or with no
    reading); `for_fit` also None on the days §2.4b leaves out for
    accumulations (the reference fit, item 1c)."""
    raw = series.get(key)
    if not raw:
        return lambda o: None
    uid = key.split("@", 1)[1]
    g = {"startDate": raw["startDate"], "values": [v if valid(v) else None for v in raw["values"]]}
    zr = {**settings["zeroRainRuns"], "missing": [], "keepDry": [], "keepReadings": [], "addAccumulations": []}
    chirps = series.get(f"rain_chirps_mm@{uid}") or series.get("rain_chirps_mm")
    prep = prepare_rain({**settings, "zeroRainRuns": zr, "rainSource": []}, {"rain_catchment_mm": g, "rain_chirps_mm": chirps})
    out_of_fit = prep["fit_window_days"] if for_fit else set()
    if diag is not None:
        diag["unit_gauge_set_aside"] += prep["diag"]["zero_run_days_set_aside"]
        diag["unit_gauge_windows"] += prep["diag"]["accumulation_windows"]

    def checked(o):
        v, src = prep["pick"](o)
        return v if src == 0 and o not in out_of_fit else None

    checked.fit_out = out_of_fit
    return checked


def reference_factors(ur: dict, settings: dict, series: dict, rain: dict, units: list[dict], diag: dict):
    """§2.4h *Reference gauge*: the 12 calendar-month factors (index 1..12),
    Σ gauge ÷ Σ CHIRPS cell over the days of the month both have a reading,
    over the whole stored records; 1 without 90 shared days and 50 mm of
    CHIRPS; clamped to 0.25–4. The gauge is the checked gauge rain (issue
    #500 item 1c): the catchment gauge as rule 2 reads it (after §2.4c–§2.4d,
    before the CHIRPS infill), a unit's own after item 6's checks. Pinned
    factors replace the fit. None when there is no reference, or its unit is
    not a land unit."""
    ref = ur.get("reference")
    if not ref:
        return None
    ref_unit = next((u for u in units if u["id"] == ref["unitId"]), None)
    if ref_unit is None:
        diag["unit_ref_not_land"] += 1
        return None
    pinned = ref.get("pinnedFactors")
    if pinned:
        return [None] + [float(x) for x in pinned], ref_unit
    if ref["gauge"] == "rain_catchment_mm":
        out_of_fit = rain["fit_window_days"]

        def gauge(o):
            # §2.4h: the fit reads the checked catchment rain over its whole record, including the days a §2.4e
            # period sets from its series (source 1), not the days the period's CHIRPS fallback fills.
            v, s_ = rain["pick"](o)
            return v if s_ in (0, 1) and o not in out_of_fit else None

        stored = Series(series.get("rain_catchment_mm"))
    else:
        gauge = unit_gauge_checked(settings, series, ref["gauge"], None, for_fit=True)
        out_of_fit = getattr(gauge, "fit_out", set())
        stored = Series(series.get(ref["gauge"]))
    cell = Series(series.get("rain_chirps_cell_mm@" + ref["unitId"]))
    n = [0] * 13
    g = [0.0] * 13
    c = [0.0] * 13
    if cell:
        for o in range(cell.start, cell.end + 1):
            cv = cell.get(o)
            gv = gauge(o)
            if valid(cv) and valid(gv):
                m = cal_month(o)
                n[m] += 1
                g[m] += gv
                c[m] += cv
            elif valid(cv) and valid(stored.get(o)):
                # A day the checks removed from the gauge (item 1c): out of the fit.
                diag["unit_ref_days_checked_out"] += 1
                if o in out_of_fit:
                    diag["unit_ref_window_days_out"] += 1
    out = [None]
    for m in range(1, 13):
        if n[m] >= 90 and c[m] >= 50:
            out.append(_clamp(g[m] / c[m], diag))
            diag["unit_ref_months_fitted"] += 1
        else:
            out.append(1.0)
    return out, ref_unit


def unit_rain_forcing(ur: dict, settings: dict, series: dict, rain: dict, days: list[int], finals: list[float], sources: list, p_used: list[float], units: list[dict], forecast_source, diag: dict, st=None) -> dict[str, list[float]]:
    """Each land unit's daily rain (§2.4h): its rule, chosen from the records
    the input holds, then the rule's chain day by day; 0 mm where no link has
    a value, and never below 0 (GR4J's rain)."""
    period_doc = ur.get("mapPeriod") or {"start": "1991-01-01", "end": "2020-12-31"}
    period = (iso_to_ord(period_doc["start"]), iso_to_ord(period_doc["end"]))
    gauge_map = ur.get("gaugeMapMm")
    c_raw = series.get("rain_catchment_mm")
    # "Catchment gauge rain": any reading at all in the stored catchment series (a negative one is a reading, §2.4b).
    has_catchment = bool(c_raw) and any(v is not None and math.isfinite(v) for v in c_raw["values"])
    gauge_level = gauge_map
    if "has_catchment" in rain:
        # §2.4i: under the catchment's station, "the catchment's rain" is the station's, at the level station MAP × r,
        # which rule 2's MAP ratio divides by (gaugeMapMm still switches rule 2 on); no station MAP, no rule 2.
        has_catchment = rain["has_catchment"]
        gauge_level = rain["gauge_level"]
    fac = rain["factors"]
    has_bias = fac.any()
    ref = reference_factors(ur, settings, series, rain, units, diag)
    # Issue #500 item 5: a CHIRPS-GEFS forecast is levelled like the unit's CHIRPS.
    gefs = forecast_source == "chirps_gefs"
    # §2.4h *CHIRPS as a unit's driver* (engine 1.114.0): unit id → 'bias' | 'raw'.
    choices = ur.get("chirpsUnits") or {}
    out: dict[str, list[float]] = {}
    for u in units:
        uid = u["id"]
        a = st.rs["units"].get(uid) if st is not None else None
        c = choices.get(uid) if isinstance(choices, dict) else None
        # A unit a station assignment names runs on the station (or as without it): the choice is ignored.
        choice = c.get("correction") if isinstance(c, dict) and c.get("correction") in ("bias", "raw") and a is None else None
        if a is not None and st.record(a["stationId"]) is not None:
            # §2.4i: the unit's station × r, its CHIRPS × the pairing's factors, then the catchment forcing × 1.
            diag["station_units"] += 1
            area = st.area_rain(a, u.get("mapMm"), Series(series.get(f"rain_chirps_mm@{uid}")), uid)
            vals = []
            for i, o in enumerate(days):
                v, kind = area(o)
                if kind == "station":
                    diag["station_unit_days"] += 1
                elif kind == "patch":
                    diag["station_patch_days"] += 1
                elif kind == "chirps":
                    diag["station_unit_chirps_days"] += 1
                else:
                    diag["station_unit_fallback_days"] += 1
                    v = p_used[i]
                vals.append(0.0 if v is None or v < 0 else v)
            out[uid] = vals
            continue
        own_g = Series(series.get(f"rain_catchment_mm@{uid}"))
        own_c = Series(series.get(f"rain_chirps_mm@{uid}"))
        has_g = any(valid(v) for v in own_g.values)
        has_c = any(valid(v) for v in own_c.values)
        map_mm = u.get("mapMm")
        cond2 = gauge_map is not None and gauge_level is not None and map_mm is not None and has_catchment
        ratio = _clamp(map_mm / gauge_level, diag) if cond2 else 1.0
        # The unit's CHIRPS, levelled (rule 3, or the reference's f × k_unit); None = unusable (item 7a).
        level = unit_chirps_level(own_c, map_mm, period, ref, fac, has_bias, diag, choice) if has_c else None
        # The choice applies only with usable CHIRPS of its own; else the rule as without it.
        driven = choice is not None and level is not None

        def lev(o, own_c=own_c, level=level, ratio=ratio):
            # A level that only shapes the unit's CHIRPS (§2.4b factors, f without k_unit) keeps the MAP ratio on top,
            # so a gap in the gauge reads at the gauge days' level (issue #500, engine 1.85.0).
            v = own_c.get(o)
            if not valid(v) or level is None:
                return None
            return level(v, o) * (ratio if level.kind == "shape" else 1.0)

        own = unit_gauge_checked(settings, series, f"rain_catchment_mm@{uid}", diag) if has_g else (lambda o: None)

        def gauge(o):
            # Rule 2's gauge rain is the prepared catchment rain "on the days it has a value": after §2.4c–§2.4d
            # and the rain-source periods (§2.4e: a period's series × its factor, source 1), before the CHIRPS
            # infill (a period day its series lacks is no gauge rain: the chain's next link).
            v, src = rain["pick"](o)
            return v if src in (0, 1) else None

        if driven:
            # Rule 3 whatever else the unit has: its own gauge isn't read.
            rule = 3
            chain = [lev]
            diag["unit_choice_" + choice] += 1
        elif has_g:
            rule = 1
            chain = [own, lev] + ([lambda o, r=ratio: None if (v := gauge(o)) is None else v * r] if cond2 else [])
            diag["unit_rule_gauge"] += 1
        elif cond2:
            rule = 2
            chain = [lambda o, r=ratio: None if (v := gauge(o)) is None else v * r, lev]
            diag["unit_rule_gauge_map"] += 1
        elif has_c:
            rule = 3
            chain = [lev]
            diag["unit_rule_chirps"] += 1
        else:
            rule = 4
            diag["unit_rule_catchment"] += 1
        if rule == 4:
            # The catchment forcing (× the areal correction, out of scope here).
            out[uid] = list(p_used)
            continue
        vals = []
        for i, o in enumerate(days):
            v = None
            for link in chain:
                v = link(o)
                if v is not None:
                    break
            if v is not None:
                diag["unit_link_days"] += 1
            else:
                # The catchment's rain (catchment ?? corrected CHIRPS ?? forecast) × the MAP ratio, else × 1;
                # a CHIRPS-GEFS forecast day levelled like the unit's usable CHIRPS instead (item 5): a level that
                # reaches the unit's MAP alone, one that only shapes it (§2.4b factors, f without k_unit) × the
                # ratio too, a raw CHIRPS (no level known) the ratio alone.
                cr = finals[i]
                if math.isnan(cr):
                    v = None
                elif gefs and sources[i] == 4 and level is not None and level.kind != "raw":
                    v = level(cr, o) * (1.0 if level.kind == "map" else ratio)
                    diag["unit_forecast_levelled"] += 1
                    if level.kind == "shape" and ratio != 1.0:
                        diag["unit_forecast_shape_ratio"] += 1
                else:
                    v = cr * ratio
                if v is not None:
                    diag["unit_catchment_days"] += 1
            vals.append(0.0 if v is None or v < 0 else v)
        out[uid] = vals
    return out


# --------------------------------------------------------------------------
# Rainfall stations (docs/model.md §2.4i, engine >= 1.91.0, issue #553)
# --------------------------------------------------------------------------

# Complete calendar years a station and the CHIRPS at it need in common for a pairing.
STATION_PAIRING_MIN_YEARS = 5
MAP_MM_MIN, MAP_MM_MAX = 1, 12000
# Coverage counts (verify/diff.py): pairings fitted and refused, months fitted and clamped, ratios clamped,
# unscaled and without a MAP, the catchment's station and its MAP from the units, station days, CHIRPS days and
# fallback days on units, station days the checks set aside and accumulation windows.
STATION_DIAG = (
    "station_pairings_fitted", "station_pairings_refused", "station_months_fitted", "station_factors_clamped",
    "station_ratio_clamped", "station_unscaled", "station_ratio_missing_map", "station_catchment",
    "station_catchment_map_from_units", "station_catchment_map_missing", "station_unit_days", "station_unit_chirps_days",
    "station_unit_fallback_days", "station_checks_set_aside", "station_windows", "station_units",
    # The patching priority (issue #612, engine 1.105.0).
    "station_patch_days", "station_patch_skipped",
    # A pairing too short to fit, levelled to the station days' level (engine 1.124.0, engine-audit.md RS8).
    "station_pairings_levelled",
)

PATCH_MAX = 8


def resolve_patch(raw, main: str) -> list:
    """An assignment's patching priority as §2.4i runs it (issue #612): absent
    or not a list = [CHIRPS]; entries that aren't a source, a second CHIRPS, a
    station listed twice and the main station left out; at most PATCH_MAX."""
    if not isinstance(raw, list):
        return ["chirps"]
    out: list = []
    for e in raw:
        if not isinstance(e, dict):
            continue
        if e.get("source") == "chirps":
            key = "chirps"
        elif e.get("source") == "station" and isinstance(e.get("stationId"), str) and 0 < len(e["stationId"]) <= 200:
            key = e["stationId"]
        else:
            continue
        if key == main or key in out:
            continue
        if len(out) >= PATCH_MAX:
            break
        out.append(key)
    return out


def station_key(sid: str) -> str:
    return f"rain_station_mm#{sid}"


def station_settings_unit_rain(settings: dict) -> dict:
    """settings.unitRain as a dict ({} without one): its mapPeriod is the period a levelled pairing's CHIRPS mean reads."""
    ur = settings.get("unitRain")
    return ur if isinstance(ur, dict) else {}


def station_settings(settings: dict) -> dict:
    """settings.rainStations with the assignments §2.4i drops (no station id) left out."""
    rs = settings.get("rainStations") or {}
    if not isinstance(rs, dict):
        return {}
    out = dict(rs)
    c = rs.get("catchment")
    out["catchment"] = c if isinstance(c, dict) and c.get("stationId") else None
    out["units"] = {k: v for k, v in (rs.get("units") or {}).items() if isinstance(v, dict) and v.get("stationId")}
    return out


def station_chirps_at(sid: str, rs: dict, series: dict) -> dict | None:
    """The CHIRPS at a station: its own cell, else the CHIRPS of the unit it stands in (`sites`); None without either."""
    cell = series.get(f"rain_chirps_station_mm#{sid}")
    if cell:
        return cell
    site = (rs.get("sites") or {}).get(sid)
    return (series.get(f"rain_chirps_mm@{site.get('unitId')}") or None) if site else None


class StationRecord:
    """A station's checked record (§2.4i): the stored record, negative
    values blanked (a no-data code in every record), through the
    catchment's §2.4c zero runs and §2.4d accumulations with its modes,
    fill threshold and data-quality limits but not its dated lists (the
    station that is the catchment gauge gets those too), compared against
    the CHIRPS at the station, else the catchment's; then the user's
    unreliable periods blanked. `value(o)` is the checked reading or None
    (a gap); `fit_value(o)` also None on the days §2.4b's fit leaves out for
    accumulations."""

    def __init__(self, sid: str, settings: dict, series: dict, rs: dict, stations: dict, diag: dict):
        raw = series[station_key(sid)]
        g = {"startDate": raw["startDate"], "values": [None if not valid(v) else v for v in raw["values"]]}
        meta = stations.get(sid) or {}
        zr = dict(settings["zeroRainRuns"])
        if not meta.get("isCatchmentGauge"):
            zr.update(missing=[], keepDry=[], keepReadings=[], addAccumulations=[])
        at = station_chirps_at(sid, rs, series)
        # The catchment gauge's checks are the catchment's, against the catchment's CHIRPS (as today's run checks
        # that record); any other station's against the CHIRPS at it, else the catchment's (random seed 4).
        chirps = series.get("rain_chirps_mm") if meta.get("isCatchmentGauge") else (at or series.get("rain_chirps_mm"))
        self.prep = prepare_rain({**settings, "zeroRainRuns": zr, "rainSource": []}, {"rain_catchment_mm": g, "rain_chirps_mm": chirps})
        self.unreliable = days_of({"start": a, "end": b} for a, b in ((rs.get("unreliable") or {}).get(sid) or []))
        self.stored = Series(g)
        self.at = Series(at) if at else None
        diag["station_checks_set_aside"] += self.prep["diag"]["zero_run_days_set_aside"]
        diag["station_windows"] += self.prep["diag"]["accumulation_windows"]

    def value(self, o: int):
        v, src = self.prep["pick"](o)
        return v if src == 0 and o not in self.unreliable else None

    def fit_value(self, o: int):
        return None if o in self.prep["fit_window_days"] else self.value(o)


def level_station_pairing(h, level_mm, period, diag: dict):
    """§2.4i *A pairing too short to fit* (engine 1.124.0, engine-audit.md
    RS8): the area's CHIRPS × one factor in every month, k = clamp(level ÷
    the CHIRPS mean annual rain), level = the station's MAP × r (the area's
    MAP when scaled and unclamped); the mean over the complete calendar years
    of the MAP period, else every complete year (unit_chirps_mean's rule).
    None (refused, as before) with no CHIRPS, no station MAP, no complete
    year or a mean of 0 mm."""
    if h is None or not h or level_mm is None:
        diag["station_pairings_refused"] += 1
        return None
    mean = unit_chirps_mean(h, period, None, {"unit_map_all_years": 0})
    if mean is None or not mean > 0:
        diag["station_pairings_refused"] += 1
        return None
    k = min(FACTOR_MAX, max(FACTOR_MIN, level_mm / mean))
    diag["station_pairings_levelled"] += 1
    return [None] + [k] * 12


def fit_station_pairing(rec: StationRecord, h, r: float, diag: dict, level_mm=None, period=None):
    """§2.4i's pairing of a station with an area (per area since engine
    1.105.0, issue #612): per calendar month Σ (station × r) ÷ Σ CHIRPS of
    the area (`h`: a unit's own, or the catchment's) over the days both have
    a reading (the checked record, accumulation windows left out), over
    their whole records; r is the area's ratio to the station. 1 without 90
    shared days and 50 mm of CHIRPS; clamped to 0.25–4. None (refused) with
    no CHIRPS for the area or fewer than 5 complete calendar years in common
    (every day of the year a reading in both, the station's record as the
    forcing reads it: a spread accumulation's days count as read, engine
    1.96.0, engine-audit.md RS6). From engine 1.124.0 a pairing with too few
    complete years, or no station record, is levelled instead when it can be
    (level_station_pairing)."""
    if h is None or not h:
        diag["station_pairings_refused"] += 1
        return None
    if not rec.stored:
        return level_station_pairing(h, level_mm, period, diag)
    lo, hi = max(rec.stored.start, h.start), min(rec.stored.end, h.end)
    n = [0] * 13
    g = [0.0] * 13
    c = [0.0] * 13
    per_year: dict[int, int] = {}
    for o in range(lo, hi + 1):
        sv, cv = rec.fit_value(o), h.get(o)
        if valid(sv) and valid(cv):
            m = cal_month(o)
            n[m] += 1
            g[m] += sv * r
            c[m] += cv
        # The complete years count on the forcing's record, the factors on the fit's (RS6).
        yv = rec.value(o)
        if valid(yv) and valid(cv):
            y = _dt.date.fromordinal(o).year
            per_year[y] = per_year.get(y, 0) + 1
    complete = sum(1 for y, k in per_year.items() if k == (_dt.date(y, 12, 31) - _dt.date(y, 1, 1)).days + 1)
    if complete < STATION_PAIRING_MIN_YEARS:
        return level_station_pairing(h, level_mm, period, diag)
    out = [None]
    for m in range(1, 13):
        if n[m] >= FIT_MIN_DAYS and c[m] >= FIT_MIN_MM:
            f = g[m] / c[m]
            cf = min(FACTOR_MAX, max(FACTOR_MIN, f))
            diag["station_months_fitted"] += 1
            if cf != f:
                diag["station_factors_clamped"] += 1
            out.append(cf)
        else:
            out.append(1.0)
    diag["station_pairings_fitted"] += 1
    return out


class Stations:
    """The run's stations: each checked record and pairing, built once."""

    def __init__(self, settings: dict, series: dict, stations: dict, diag: dict):
        self.rs = station_settings(settings)
        self.settings, self.series, self.stations, self.diag = settings, series, stations or {}, diag
        self._rec: dict[str, StationRecord | None] = {}
        self._pair: dict[tuple, list | None] = {}

    def record(self, sid: str):
        if sid not in self._rec:
            self._rec[sid] = StationRecord(sid, self.settings, self.series, self.rs, self.stations, self.diag) if self.series.get(station_key(sid)) else None
        return self._rec[sid]

    def pairing(self, sid: str, area_id, h, r: float):
        """The pairing of station `sid` with an area (a unit's id, or None for the catchment) whose CHIRPS is `h`,
        read at the area's ratio `r` to the station: one per area and station (issue #612)."""
        key = (sid, area_id)
        if key not in self._pair:
            rec = self.record(sid)
            # The level a pairing too short to fit brings the CHIRPS to: the station's MAP × r (engine 1.124.0).
            st_map = (self.stations.get(sid) or {}).get("mapMm")
            level = st_map * r if isinstance(st_map, (int, float)) and MAP_MM_MIN <= st_map <= MAP_MM_MAX else None
            pd = (station_settings_unit_rain(self.settings).get("mapPeriod")) or {"start": "1991-01-01", "end": "2020-12-31"}
            period = (iso_to_ord(pd["start"]), iso_to_ord(pd["end"]))
            if rec is None:
                self._pair[key] = level_station_pairing(h, level, period, self.diag)
            else:
                self._pair[key] = fit_station_pairing(rec, h, r, self.diag, level, period)
        return self._pair[key]

    def ratio(self, a: dict, sid: str, area_map) -> float:
        if a.get("scaleToMap") is False:
            self.diag["station_unscaled"] += 1
            return 1.0
        st_map = (self.stations.get(sid) or {}).get("mapMm")
        if area_map is None or st_map is None:
            self.diag["station_ratio_missing_map"] += 1
            return 1.0
        f = area_map / st_map
        r = min(FACTOR_MAX, max(FACTOR_MIN, f))
        if r != f:
            self.diag["station_ratio_clamped"] += 1
        return r

    def area_rain(self, a: dict, area_map, chirps: Series, area_id, r: float | None = None):
        """The area's rain by §2.4i's rule, o → (value, kind) with kind
        'station', 'patch' (a patch station × its own ratio, issue #612) or
        'chirps', or (None, None) for the area's next fallback. The patching
        priority's first source with a value fills a gap in the main station."""
        sid = a["stationId"]
        rec = self.record(sid)
        if r is None:
            r = self.ratio(a, sid, area_map)
        links = []
        for p in resolve_patch(a.get("patch"), sid):
            if p == "chirps":
                against = a.get("correctAgainst") or sid
                f = self.pairing(against, area_id, chirps, self.ratio(a, against, area_map))
                links.append(("chirps", f))
                continue
            prec = self.record(p)
            # Skipped: no record, or no MAP of its own to scale by under scaling.
            if prec is None or (a.get("scaleToMap") is not False and (self.stations.get(p) or {}).get("mapMm") is None):
                self.diag["station_patch_skipped"] += 1
                continue
            links.append(("patch", (prec, self.ratio(a, p, area_map))))

        def rain(o):
            v = rec.value(o)
            if v is not None:
                return v * r, "station"
            for kind, f in links:
                if kind == "patch":
                    w = f[0].value(o)
                    if w is not None:
                        return w * f[1], "patch"
                elif f is not None:
                    w = chirps.get(o)
                    if valid(w):
                        return w * f[cal_month(o)], "chirps"
            return None, None

        return rain


def catchment_map(rs: dict, farms: list[dict], diag: dict):
    """The catchment MAP for its station's ratio (§2.4i): catchmentMapMm when
    usable, else the land units' area-weighted mean MAP (None when any land
    unit has none)."""
    m = rs.get("catchmentMapMm")
    if isinstance(m, (int, float)) and MAP_MM_MIN <= m <= MAP_MM_MAX:
        return float(m)
    land = sorted((f for f in farms if (f.get("areaKm2") or 0) > 0), key=lambda x: x["id"])
    if not land or any(f.get("mapMm") is None for f in land):
        diag["station_catchment_map_missing"] += 1
        return None
    num = den = 0.0
    for f in land:
        num += f["mapMm"] * f["areaKm2"]
        den += f["areaKm2"]
    diag["station_catchment_map_from_units"] += 1
    return num / den


def station_catchment_rain(st: Stations, rain: dict, farms: list[dict]) -> dict:
    """The catchment rain under its station (§2.4i): station × r on the
    station's days, the catchment CHIRPS × the pairing's factors on the
    others, then the forecast. The stored catchment gauge isn't read, and
    there are no §2.4b factors. The run window follows the station's record
    in the gauge's place. Returns a `rain` dict as prepare_rain's, or the
    one given when the catchment has no station (or its station no record)."""
    a = st.rs.get("catchment")
    if not a or st.record(a["stationId"]) is None:
        return rain
    series = st.series
    h = Series(series.get("rain_chirps_mm"))
    fc = Series(series.get("rain_forecast_mm"))
    cmap = catchment_map(st.rs, farms, st.diag)
    r = st.ratio(a, a["stationId"], cmap)
    area = st.area_rain(a, cmap, h, None, r)
    rec = st.record(a["stationId"])
    # The level the catchment rain is at, which rule 2 of §2.4h divides a unit's MAP by: station MAP × r.
    st_map = (st.stations.get(a["stationId"]) or {}).get("mapMm")

    def pick(o):
        v, kind = area(o)
        # A patch station's day is the catchment rain at its level, as the main station's is (issue #612).
        if kind == "station" or kind == "patch":
            if kind == "patch":
                st.diag["station_patch_days"] += 1
            return v, 0
        if kind == "chirps":
            return v, 2
        v = fc.get(o)
        if v is not None:
            return v, 4
        return None, None

    # The run window: the first (last) day, inside the spans of the station's stored record, the CHIRPS and the
    # forecast, that the catchment rain has a value: a station or patch day, a corrected CHIRPS day (none when the
    # pairing is refused or CHIRPS isn't in the patching priority) or a forecast day.
    cands = []
    spans = [(x.start, x.end) for x in (rec.stored, h, fc) if x]
    lo_, hi_ = (min(x for x, _ in spans), max(y for _, y in spans)) if spans else (0, -1)
    fc_days = [fc.start + i for i, v in enumerate(fc.values) if v is not None and math.isfinite(v)]
    has_days = [o for o in range(lo_, hi_ + 1) if area(o)[0] is not None]
    st_days = [o for o in range(rec.stored.start, rec.stored.end + 1) if rec.value(o) is not None] if rec.stored else []
    for d_ in (has_days, fc_days):
        if d_:
            cands.append((d_[0], d_[-1]))
    has = bool(st_days)
    st.diag["station_catchment"] += 1
    return {
        "diag": {k: 0 for k in rain["diag"]},
        "pick": pick,
        "factors": ChirpsFactors([[None] * 13]),
        "fit_factors": ChirpsFactors([[None] * 13]),
        # A §2.4h reference gauge of the catchment rain leaves the station's accumulation windows out.
        "fit_window_days": rec.prep["fit_window_days"],
        "gauge_level": None if st_map is None else st_map * r,
        "first": min(x for x, _ in cands) if cands else None,
        "last": max(y for _, y in cands) if cands else None,
        "chirps": h,
        "bias_on": False,
        "has_catchment": has,
    }


# A river off-take sized by a diversion curve (§2.6a, engine >= 1.113.0): it diverts a · x^b percent of the river's
# flow at the off-take, at most the largest share of it, x in the curve's flow unit (m3/day per one of each).
DIVERSION_UNIT_M3_DAY = {"L/s": 86.4, "m3/s": 86400.0, "m3/day": 1.0, "Ml/day": 1000.0}


def diversion_curves(t: dict):
    """The rule's curve in each water-year month (Oct-Sep, §2.6a, engine >= 1.114.0), None in a month that takes up
    to its rate (a maximum month); or None for the whole rule when it can't run: a monthly list that isn't twelve
    entries, has no curve, sits beside the one-curve fields, or has an incomplete month, or without a list an
    incomplete one curve. Such a rule takes nothing. Without a list, the one curve in every month (engine 1.113.0)."""
    ml = t.get("monthlyDiversion")
    if ml is None:
        c = diversion_curve(t)
        return None if c is None else [c] * 12
    if not isinstance(ml, list) or len(ml) != 12 or not any(x is not None for x in ml):
        return None
    if any(t.get(k) is not None for k in ("diversionCoefficient", "diversionExponent", "diversionMaxPct")):
        return None
    out = []
    for x in ml:
        if x is None:
            out.append(None)
            continue
        if not isinstance(x, dict):
            return None
        c = diversion_curve({"diversionCoefficient": x.get("coefficient"), "diversionExponent": x.get("exponent"),
                             "diversionMaxPct": x.get("maxPct"), "diversionFlowUnit": t.get("diversionFlowUnit"),
                             "diversionFlowBasis": t.get("diversionFlowBasis")})
        if c is None:
            return None
        out.append(c)
    return out


def diversion_curve(t: dict):
    """(a, b, largest share, m3/day per unit, reads the natural flow) of a rule's diversion curve, or None when it
    is incomplete (a <= 0, b not a number, a largest share outside (0, 1], an unknown unit or basis): such a rule
    diverts nothing (§2.6a)."""

    def num(v):
        return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)

    a, b = t.get("diversionCoefficient"), t.get("diversionExponent")
    top = t.get("diversionMaxPct")
    top = 1.0 if top is None else top
    unit, basis = t.get("diversionFlowUnit"), t.get("diversionFlowBasis")
    if not (num(a) and a > 0) or not num(b) or not (num(top) and 0 < top <= 1):
        return None
    if unit not in DIVERSION_UNIT_M3_DAY or basis not in (None, "modelled", "natural"):
        return None
    return (a, b, top, DIVERSION_UNIT_M3_DAY[unit], basis == "natural")


def diversion_share(c, x: float) -> float:
    """The share of the river a diversion curve takes when the flow it reads is x m3/day: MIN(largest, a · x^b / 100),
    nothing at no flow; a share past any float (x -> 0 with b < 0) is the largest."""
    if not x > 0:
        return 0.0
    try:
        s = c[0] * (x / c[3]) ** c[1] / 100
    except OverflowError:
        s = math.inf
    return min(c[2], s) if s > 0 else 0.0


def split_destinations(t: dict):
    """A transfer's destinations as (nodeId, share) pairs when it splits between two or more that can run (§2.6,
    engine >= 1.114.0): one to five, each share in (0, 1], together 100 % within 0.01 %, none twice, none the source,
    the first one its toNodeId. None for a rule with one destination, or a list the run can't use (it then runs as all
    of it to toNodeId)."""
    d = t.get("destinations")
    if not isinstance(d, list) or len(d) < 2 or len(d) > 5:
        return None
    pairs = []
    for x in d:
        if not isinstance(x, dict):
            return None
        nid, p = x.get("nodeId"), x.get("pct")
        if not (nid is None or isinstance(nid, str)):
            return None
        if not (isinstance(p, (int, float)) and not isinstance(p, bool) and math.isfinite(p) and 0 < p <= 1):
            return None
        pairs.append((nid, float(p)))
    ids = [nid for nid, _ in pairs]
    if len(set(ids)) != len(ids) or t["fromNodeId"] in ids or ids[0] != t.get("toNodeId"):
        return None
    if abs(sum(p for _, p in pairs) - 1) > 1e-4:
        return None
    return pairs


def split_transfers(transfers: list[dict]) -> list[dict]:
    """Each transfer split between destinations as one rule per destination (§2.6, engine >= 1.114.0): the piece
    "<id>#<k>" sends to destination k, with share p of the rule's rates and daily cap and, sized by a curve, p of
    the curve's share of the river (a and the largest share, which is 1 when unset, times p), so the pieces
    together take what the one rule would and each its share. Every other field is the rule's. A rule sized to its
    destinations' need marks its pieces (_split_of, _split_pct): they ask their share of the sum of their
    destinations' needs (the need-sharing below)."""
    out = []
    for t in transfers:
        pairs = split_destinations(t)
        if pairs is None:
            out.append(t)
            continue
        for k, (nid, p) in enumerate(pairs):
            q = dict(t)
            q["id"] = f"{t['id']}#{k}"
            q["toNodeId"] = nid
            q["destinations"] = None
            q["maxRateM3s"] = t["maxRateM3s"] * p
            if t.get("monthlyRateM3s"):
                q["monthlyRateM3s"] = [r * p for r in t["monthlyRateM3s"]]
            if t.get("dailyCapM3") is not None:
                q["dailyCapM3"] = t["dailyCapM3"] * p
            if t.get("sizing") == "diversionCurve":
                if isinstance(t.get("monthlyDiversion"), list):
                    q["monthlyDiversion"] = [
                        None if c is None else {"coefficient": c["coefficient"] * p, "exponent": c["exponent"],
                                                "maxPct": (1.0 if c.get("maxPct") is None else c["maxPct"]) * p}
                        for c in t["monthlyDiversion"]]
                elif isinstance(t.get("diversionCoefficient"), (int, float)):
                    q["diversionCoefficient"] = t["diversionCoefficient"] * p
                    top = t.get("diversionMaxPct")
                    q["diversionMaxPct"] = (1.0 if top is None else top) * p
            q["_split_of"] = t["id"]
            q["_split_pct"] = p
            out.append(q)
    return out


def run(doc: dict) -> dict:
    doc = apply_scenario_ops(doc)
    settings = merge_settings(doc.get("settings") or {})
    # A copy: the run sets each day's dam capacity and survey curve on its nodes (§2.7g).
    model = copy.deepcopy(doc["model"])
    # A rule split between destinations runs as one rule per destination (§2.6, engine >= 1.114.0).
    model["transfers"] = split_transfers(model.get("transfers") or [])
    series = doc.get("series") or {}
    rain = prepare_rain(settings, series)
    # §2.4i: the catchment's station replaces its rain; the stations' records and pairings, built once.
    sdiag = {k: 0 for k in STATION_DIAG}
    st = Stations(settings, series, doc.get("stations"), sdiag)
    rain = station_catchment_rain(st, rain, [x for x in model["nodes"] if x["kind"] == "farm"])

    start = iso_to_ord(settings["simulationStart"]) if settings.get("simulationStart") else rain["first"]
    end = iso_to_ord(settings["simulationEnd"]) if settings.get("simulationEnd") else rain["last"]
    days = list(range(start, end + 1))
    n = len(days)
    wm = [wy_month(o) for o in days]
    mdays = month_days(settings)

    out: list[dict] = []
    diag = dict(rain["diag"])
    diag.update(chirps_days=0, forecast_days=0, forecast_tail=0, room_bound=0, band_split=0, transfer_days=0,
                charge_days=0, multi_site_charge_days=0, dead_storage_days=0, spill_days=0,
                # Phase 2a: days (unit-days) each feature did something.
                borehole_days=0, borehole_to_dam_days=0, borehole_annual_cap_days=0, depletion_owed_days=0,
                cap_bound_days=0, full_allocation_units=0, floor_days=0, object_shortage_days=0,
                offtake_days=0, offtake_return_days=0, user_days=0, junior_short_days=0, senior_pass_days=0,
                river_pump_days=0, river_take_days=0, trigger_hold_days=0, curve_days=0, release_days=0, hands_off_days=0,
                divert_by_month_days=0, reach_loss_days=0, baseflow_days=0,
                # Engine >= 1.114.0: piece-days a split rule moved water, days a formula month and a maximum month of a
                # rule sized by a curve by month took water.
                split_days=0, formula_month_days=0, maximum_month_days=0,
                # Phase 2b: land cover's units, the units whose patches were scaled to the unit, unit-days above q.
                land_cover_units=0, land_cover_scaled=0, land_cover_above_q=0,
                # Phase 2b: development during the run (§2.7g): dams whose capacity changes, unit-days with no capacity,
                # unit-days a shrinking dam spilled what it could no longer hold, units with an abstraction date.
                dev_dams=0, dev_no_capacity_days=0, dev_shrink_spill_days=0, abstraction_from_units=0,
                # Phase 2b: unit-days a dated demand factor window covered (counted once per read).
                demand_window_days=0,
                # Per-unit rain (§2.4h): units on each rule, clamped factors, CHIRPS MAP fallbacks, unit-days per link.
                unit_rule_gauge=0, unit_rule_gauge_map=0, unit_rule_chirps=0, unit_rule_catchment=0, unit_clamped=0,
                unit_map_all_years=0, unit_chirps_bias=0, unit_link_days=0, unit_catchment_days=0,
                # The reference gauge (§2.4h, engine >= 1.80.0): units levelled by it, months fitted, references not on a land unit.
                unit_chirps_reference=0, unit_ref_months_fitted=0, unit_ref_not_land=0,
                # CHIRPS as a unit's driver (engine 1.114.0).
                unit_choice_bias=0, unit_choice_raw=0, unit_choice_bias_k=0,
                # Issue #500's decisions: k_unit from a MAP, unusable CHIRPS (7a), CHIRPS-GEFS forecast days levelled (5),
                # a unit gauge's days set aside and accumulation windows (6), reference fit days the checks left out (1c).
                unit_k_from_map=0, unit_chirps_unusable=0, unit_forecast_levelled=0, unit_forecast_shape_ratio=0, unit_gauge_set_aside=0,
                unit_gauge_windows=0, unit_ref_days_checked_out=0, unit_ref_window_days_out=0)
    diag.update(sdiag)
    st.diag = diag

    def put(node_id, key, values):
        out.append({"nodeId": node_id, "key": key, "values": values})

    # ---- rain -----------------------------------------------------------
    finals = []
    sources = []
    for o in days:
        v, src = rain["pick"](o)
        finals.append(NAN if v is None else v)
        sources.append(src)
    diag["chirps_days"] = sum(1 for x in sources if x == 2)
    diag["forecast_days"] = sum(1 for x in sources if x == 4)
    p_used = [0.0 if (math.isnan(v) or v < 0) else v for v in finals]
    thr = settings["calibration"]["rainThresholdMm"]
    rain_demand = [v if v > thr else 0.0 for v in p_used]
    put(None, "rain_final", finals)

    # ---- GR4J -----------------------------------------------------------
    g = settings["gr4j"]
    apan = [float(x) for x in settings["apanMm"]]
    # §2.3b (engine >= 1.117.0): CCWR A-pan (Hydrological Unit), each land unit on its own row; the catchment row
    # (every other reader) is the covered units' rows area-weighted, and the daily A-pan record isn't read.
    apan_units = apan_units_of(settings, model["nodes"])
    unit_apan: dict[str, list[float]] = {}
    if apan_units is not None:
        unit_apan, apan = apan_units
        series = {k: v for k, v in series.items() if k != "evap_apan_mm"}
        diag["apan_units"] = len(unit_apan)
    # §2.3a (engine >= 0.38.0, issue #45): a daily A-pan record (evap_apan_mm) is the day's A-pan wherever it has a
    # value >= 0; any other day (none, negative, outside the record) reads the month's mean spread over the month.
    # Crop demand, dam evaporation and GR4J's PE under pan coefficient x A-pan all read it.
    apan_s = Series(series.get("evap_apan_mm"))
    apan_day = [v if (v := apan_s.get(o)) is not None and v >= 0 else None for o in days]
    diag["apan_daily_days"] = sum(1 for v in apan_day if v is not None)
    pe = settings["pe"]
    # §2.4a (engine ≥ 1.104.0, issue #604 R5-E): under a monthly PE row a daily
    # reference ET record (evap_et0_mm) is the day's PE as it stands wherever it
    # has a value ≥ 0; never read under pan coefficient × A-pan.
    et0 = Series(series.get("evap_et0_mm")) if pe.get("kind") == "monthly" else Series(None)
    pet = []
    for i, (o, m) in enumerate(zip(days, wm)):
        e = et0.get(o)
        if e is not None and e >= 0:
            pet.append(float(e))
            continue
        if pe.get("kind") != "monthly" and apan_day[i] is not None:
            pet.append(settings["panCoefficient"][m] * apan_day[i])
            continue
        if pe.get("kind") == "monthly":
            monthly = pe["mm"][m]
        else:
            monthly = settings["panCoefficient"][m] * apan[m]
        pet.append(monthly / calendar_days_in_month(o))
    # §2.4f: the forecast tail (forecast-sourced days after the last day of
    # any other source) is never cycled into the warm-up.
    last_obs = max((i for i, s in enumerate(sources) if s in (0, 1, 2, 3)), default=None)
    hist = n
    if last_obs is not None:
        tail = [i for i in range(last_obs + 1, n) if sources[i] == 4]
        if tail:
            hist = tail[0]
            diag["forecast_tail"] = n - hist
    # §2.4a: no evaporation, no run (GR4J_NO_PET).
    if pe.get("kind") == "monthly":
        no_pet = all(x == 0 for x in pe["mm"]) and not any((v := et0.get(o)) is not None and v > 0 for o in days)
    else:
        # §2.3a: a daily A-pan value above 0 on a run day counts as evaporation when any month's pan coefficient is
        # above 0, that day's or not (probes apan-daily-no-pet, apan-daily-outside-run).
        no_pet = all(settings["panCoefficient"][m] * apan[m] == 0 for m in range(12)) and not (
            any(v is not None and v > 0 for v in apan_day) and any(c > 0 for c in settings["panCoefficient"])
        )
    if no_pet:
        raise Refused("GR4J_NO_PET")
    farms = [x for x in model["nodes"] if x["kind"] == "farm"]
    # §2.4h: Per unit is the only flow generation method (engine >= 1.109.0, issue #658). An absent or null setting,
    # and the retired {mode: "catchment"} (Fragmentation), run Per unit, keeping the rest of the stored setting.
    ur = dict(settings.get("unitRain") or {}) if isinstance(settings.get("unitRain") or {}, dict) else {}
    ur["mode"] = "perUnit"
    per_unit = True
    units = sorted((f for f in farms if (f.get("areaKm2") or 0) > 0), key=lambda x: x["id"]) if per_unit else []
    if not units:
        # No land unit: GR4J runs on the catchment rain, as without the setting (probe unit-rain-no-land-unit).
        per_unit = False
    area_km2 = settings["calibration"].get("catchmentAreaKm2")
    if per_unit or area_km2 is None:
        # Per-unit rain: the land units' areas summed, catchmentAreaKm2 ignored (§2.4h).
        area_km2 = 0.0
        for f in sorted(farms, key=lambda x: x["id"]):
            area_km2 += f.get("areaKm2") or 0
    if not area_km2 > 0:
        raise Refused("catchment area is 0")
    local: dict[str, list[float]] | None = None
    if not per_unit:
        model_g = Gr4j(g["x1"], g["x2"], g["x3"], g["x4"])
        for k in range(int(g.get("warmupDays", 365))):
            i = k % hist if hist > 0 else 0
            model_g.step(p_used[i], pet[i])
        natural, aet, prod, rout, uhs, exch = [], [], [], [], [], []
        for i in range(n):
            r = model_g.step(p_used[i], pet[i])
            natural.append(r["q"] * area_km2 * 1000)
            aet.append(r["aet"])
            prod.append(model_g.s)
            rout.append(model_g.r)
            uhs.append(model_g.uh_store())
            exch.append(r["exchange"])
        rain_gr4j = p_used
    else:
        forcing = unit_rain_forcing(ur, settings, series, rain, days, finals, sources, p_used, units, doc.get("forecastRainSource"), diag, st)
        local = {}
        acc = {k: [0.0] * n for k in ("rain", "aet", "prod", "rout", "uh", "exch")}
        natural = [0.0] * n
        # §2.10n (engine 1.110.0, issue #659): each land unit on its calibration location's X1–X4.
        zone_p = location_params(settings, model["nodes"], units)
        diag["zone_units"] = diag.get("zone_units", 0) + len(zone_p)
        # §2.3b: a unit with its own A-pan row runs GR4J on pan coefficient × that row (not under a monthly PE row).
        def unit_pet(uid: str) -> list[float]:
            row = unit_apan.get(uid)
            if row is None or pe.get("kind") == "monthly" or row == apan:
                return pet
            return [settings["panCoefficient"][m] * row[m] / calendar_days_in_month(o) for o, m in zip(days, wm)]

        unit_pets = {u["id"]: unit_pet(u["id"]) for u in units}
        if any(unit_pets[u["id"]] is not pet for u in units):
            # The catchment's PE series: the units' own, area-weighted (node-id order).
            area_u = 0.0
            for u in units:
                area_u += float(u["areaKm2"])
            mixed = [0.0] * n
            for u in units:
                w = float(u["areaKm2"]) / area_u
                x = unit_pets[u["id"]]
                for i in range(n):
                    mixed[i] = mixed[i] + x[i] * w
            catchment_pet = mixed
        else:
            catchment_pet = pet
        for u in units:
            a = float(u["areaKm2"])
            pu = forcing[u["id"]]
            upet = unit_pets[u["id"]]
            zp = zone_p.get(u["id"], g)
            gu = Gr4j(zp["x1"], zp["x2"], zp["x3"], zp["x4"])
            for k in range(int(g.get("warmupDays", 365))):
                i = k % hist if hist > 0 else 0
                gu.step(pu[i], upet[i])
            q = []
            for i in range(n):
                r = gu.step(pu[i], upet[i])
                q.append(r["q"] * a * 1000)
                acc["rain"][i] += a * pu[i]
                acc["aet"][i] += a * r["aet"]
                acc["prod"][i] += a * gu.s
                acc["rout"][i] += a * gu.r
                acc["uh"][i] += a * gu.uh_store()
                acc["exch"][i] += a * r["exchange"]
                natural[i] += q[i]
            local[u["id"]] = q
            put(u["id"], "rain_unit", pu)
            put(u["id"], "runoff_natural", q)
        # The catchment's GR4J series are the units' area-weighted means (§2.4h).
        rain_gr4j, aet, prod, rout, uhs, exch = ([v / area_km2 for v in acc[k]] for k in ("rain", "aet", "prod", "rout", "uh", "exch"))
        pet = catchment_pet
    put(None, "rain_used", rain_gr4j)
    put(None, "pet", pet)
    put(None, "aet", aet)
    put(None, "production_store", prod)
    put(None, "routing_store", rout)
    put(None, "uh_store", uhs)
    put(None, "natural_flow", natural)
    # §2.10n: the exchange series is written when the catchment's X2, or any applied location's, is not 0.
    if g["x2"] != 0 or (per_unit and any(p["x2"] != 0 for p in location_params(settings, model["nodes"], units).values())):
        put(None, "exchange", exch)
    if rain["chirps"] and rain["bias_on"] and rain["fit_factors"].any():
        put(None, "chirps_factor", [NAN if rain["fit_factors"].at(o) is None else rain["fit_factors"].at(o) for o in days])
        put(
            None,
            "rain_chirps_corrected",
            [NAN if (v := corrected_chirps(rain["chirps"], rain["fit_factors"], o, True)) is None else v for o in days],
        )


    # ---- demand (§2.3, §2.3 item 4a, §2.7c, §2.7f) ------------------------
    crops = {c["id"]: c for c in model.get("crops", [])}
    # §2.5, §2.5b (engine >= 1.105.0, issues #615, #616): each unit's one share, its natural MAR share: its own runoff
    # (Per unit's, or Fragmentation's share runs) over the complete water years of the historical days (else all of
    # them) / the units' total, a negative day counting 0. No runoff over the period: the area shares. No land unit:
    # every share 0. It splits the EWR and the senior users' claims (§2.7c); Fragmentation, whose flow it split too, is
    # retired (engine >= 1.109.0). The area,
    # Hi/Lo MAP and specific flow shares (settings.flowShareMethod) are retired and ignored, as settings.ewrSplit is.
    shares = {x["id"]: 0.0 for x in farms}
    # The area shares: each land unit's area / the land units' total (the fallback with no runoff over the period).
    area_share = {x["id"]: (float(x.get("areaKm2") or 0) if (x.get("areaKm2") or 0) > 0 else 0.0) for x in farms}
    atot = 0.0
    for fid in sorted(area_share):
        atot += area_share[fid]
    area_share = {fid: (a / atot if atot > 0 else 0.0) for fid, a in area_share.items()}
    split_src = local
    if split_src is not None:
        full = [i for i in range(hist) if water_year(days[i]) != water_year(days[0]) or _dt.date.fromordinal(days[0]).strftime("%m-%d") == "10-01"]
        full = [i for i in full if water_year(days[i]) != water_year(days[hist - 1]) or _dt.date.fromordinal(days[hist - 1]).strftime("%m-%d") == "09-30"]
        period = full if full else list(range(hist))
        vol = {}
        for x in sorted(farms, key=lambda f: f["id"]):
            q = split_src.get(x["id"])
            v = 0.0
            if q is not None:
                for i in period:
                    if q[i] > 0 and math.isfinite(q[i]):
                        v += q[i]
            vol[x["id"]] = v
        tot = 0.0
        for fid in sorted(vol):
            tot += vol[fid]
        if tot > 0 and math.isfinite(tot):
            shares = {fid: v / tot for fid, v in vol.items()}
            diag["ewr_split_mar"] = diag.get("ewr_split_mar", 0) + 1
        else:
            shares = dict(area_share)
            diag["ewr_split_area"] = diag.get("ewr_split_area", 0) + 1
    # ---- land cover (§2.5a, engine >= 0.24.0) ------------------------------
    # Per farm with an area, its patches in id order: f = area x cover / the farm's area (scaled together to 1 when
    # their condensed areas add up to more than the farm, probe land-cover-overfull); MAR_u = sum f x mar, LOW_u =
    # sum f x lowFlow (the class's, or the patch's own factors). Each day, with I0 the unit's natural runoff and
    # q = share x the catchment natural flow's Q75 over the historical days (the 25th percentile, linear between
    # ranks: probe land-cover-q75): reduction = LOW_u MIN(I0, q) + MAR_u MAX(I0 - q, 0), never more than I0.
    lc_red: dict[str, list[float]] = {}
    lc_by: dict[str, list[dict]] = {}
    lc_nodes = {x["id"]: x for x in model["nodes"]}
    for pch in model.get("landCover") or []:
        nd = lc_nodes.get(pch.get("nodeId"))
        if nd is None or nd["kind"] != "farm" or not (nd.get("areaKm2") or 0) > 0:
            continue
        lc_by.setdefault(nd["id"], []).append(pch)
    if lc_by:
        hn = sorted(natural[:hist])
        pos = 0.25 * (len(hn) - 1)
        lo_ = int(math.floor(pos))
        q75 = hn[lo_] + (pos - lo_) * (hn[min(lo_ + 1, len(hn) - 1)] - hn[lo_]) if hn else 0.0
        for fid, lst in lc_by.items():
            fa = float(lc_nodes[fid]["areaKm2"])
            fs = []
            for pch in sorted(lst, key=lambda p_: p_["id"]):
                cls = LAND_COVER_CLASSES.get(pch["coverClass"], (0.0, 0.0))
                fac = pch.get("factors")
                mar, low = (fac["mar"], fac["lowFlow"]) if fac else cls
                fs.append((float(pch["areaKm2"]) * float(pch["densityPct"]) / fa, mar, low))
            tot_f = 0.0
            for f_, _, _ in fs:
                tot_f += f_
            k_ = 1.0 / tot_f if tot_f > 1 else 1.0
            if tot_f > 1:
                diag["land_cover_scaled"] += 1
            mar_u = low_u = 0.0
            for f_, mar, low in fs:
                mar_u += f_ * k_ * mar
                low_u += f_ * k_ * low
            q = shares.get(fid, 0.0) * q75
            i0s = local[fid] if local is not None and fid in local else [natural[i] * shares.get(fid, 0.0) for i in range(n)]
            red = []
            for v in i0s:
                r_ = low_u * min(v, q) + mar_u * max(v - q, 0.0)
                red.append(min(r_, v) if v > 0 else 0.0)
            lc_red[fid] = red
            diag["land_cover_units"] += 1
            diag["land_cover_above_q"] += sum(1 for v in i0s if v > q)
        tot_r = [0.0] * n
        for fid in sorted(lc_red):
            for i in range(n):
                tot_r[i] += lc_red[fid][i]
        put(None, "landcover_reduction", tot_r)

    eff_monthly = settings.get("effectiveRainFractionMonthly")
    store_mm = settings["effectiveRainStoreMm"]
    nodes = model["nodes"]
    by_id = {x["id"]: x for x in nodes}
    users = [x for x in nodes if x["kind"] == "user"]
    # §2.3 item 4a: the nodes' demand factors, from settings.demandFactorFrom on.
    dff = settings.get("demandFactorFrom")
    dff_o = iso_to_ord(dff) if isinstance(dff, str) and _is_iso(dff) else None
    # §2.7g (engine >= 1.30.0): the first day a farm or a water user takes water.
    abs_from = {x["id"]: iso_to_ord(x["abstractionFrom"]) for x in nodes
                if x["kind"] in ("farm", "user") and isinstance(x.get("abstractionFrom"), str) and _is_iso(x["abstractionFrom"])}
    diag["abstraction_from_units"] += len(abs_from)

    def dfac(x, i, part=None):
        """The day's demand factor on a node, or on one part of a farm's demand (`crops`, or a demand object
        category): demandFactor[m] x the part's partDemandFactor[m] (engine >= 1.45.0, farms only) x each dated
        window covering the day, the whole demand's and the part's (engine >= 1.82.0); 1 before demandFactorFrom."""
        if dff_o is not None and days[i] < dff_o:
            return 1.0
        m = wm[i]
        f = x.get("demandFactor")
        v = float(f[m]) if f else 1.0
        if part is not None and x["kind"] == "farm":
            pf = (x.get("partDemandFactor") or {}).get(part)
            if pf:
                v *= float(pf[m])
        for w in x.get("demandFactorWindows") or []:
            if w.get("part") is not None and w.get("part") != part:
                continue
            if (w.get("from") is None or days[i] >= iso_to_ord(w["from"])) and (w.get("to") is None or days[i] <= iso_to_ord(w["to"])):
                v *= float(w["factor"][m])
                diag["demand_window_days"] += 1
        return v

    fd: dict[str, dict] = {}
    # The model's irrigation systems by id (engine >= 1.72.0), else the SABI defaults.
    systems = {x["id"]: x["efficiency"] for x in model["irrigationSystems"]} if model.get("irrigationSystems") else dict(DEFAULT_SYSTEMS)
    for f in farms:
        rows = [
            (crops[a["cropId"]], a["areaM2"], a)
            for a in sorted(
                (a for a in model.get("cropAreas", []) if a["nodeId"] == f["id"] and a["cropId"] in crops),
                key=lambda a: (a["cropId"], a["areaM2"]),
            )
        ]
        cropped = 0.0
        for _, a, _p in rows:
            cropped += a
        f_apan = unit_apan.get(f["id"], apan)
        e = farm_efficiency(f, rows, f_apan, systems)
        smax = cropped * store_mm / 1000
        w = 0.0
        gross_s, eff_s, soil_s, F_s, D_s, F0_s = [], [], [], [], [], []
        for i, m in enumerate(wm):
            gross = 0.0
            for crop, a, _p in rows:
                if apan_day[i] is not None:
                    gross += a * crop["cropFactor"][m] * apan_day[i] / 1000
                else:
                    gross += a * (f_apan[m] * crop["cropFactor"][m]) / 1000 / mdays[m]
            frac = eff_monthly[m] if eff_monthly else settings["effectiveRainFraction"]
            pe_m3 = cropped * frac / 1000 * rain_demand[i]
            available = w + pe_m3
            need = max(0.0, gross)
            # Rain short of the need by no more than 1e-12 of it covers it (§2.3).
            used = need if need - available <= 1e-12 * need else available
            # §2.7g: before abstractionFrom the unit's demand is 0; the store and the rain used run as usual.
            on_ = 0.0 if f["id"] in abs_from and days[i] < abs_from[f["id"]] else 1.0
            F0_s.append((need - used) * on_)
            F = (need - used) * dfac(f, i, "crops") * on_
            w = min(smax, max(0.0, available - used))
            gross_s.append(gross)
            eff_s.append(used)
            soil_s.append(w / cropped * 1000 if cropped > 0 else 0.0)
            F_s.append(F)
            D_s.append(F / e)
        fd[f["id"]] = {"gross": gross_s, "eff": eff_s, "soil": soil_s, "F": F_s, "Dc": D_s, "e": e, "F0": F0_s}

    # Demand objects (§2.7f): enabled, on a farm, in id order.
    objs: dict[str, list[dict]] = {f["id"]: [] for f in farms}
    for ob in sorted(model.get("demandObjects") or [], key=lambda o: o["id"]):
        if not ob.get("enabled", True) or ob.get("nodeId") not in by_id or by_id[ob["nodeId"]]["kind"] != "farm":
            continue
        objs[ob["nodeId"]].append(ob)
    obj_dem: dict[str, list[float]] = {}
    obj_floor: dict[str, list[float]] = {}
    # Each object's demand before the demand factor (its month × its schedule): a full allocation fits on it.
    obj_raw: dict[str, list[float]] = {}
    obj_B: dict[str, float] = {}
    for fid, lst in objs.items():
        x = by_id[fid]
        for ob in lst:
            per_unit = ob.get("sizing") == "perUnit"
            loss = (ob.get("lossPct") or 0.0) if per_unit else 0.0
            if per_unit:
                mf = ob.get("monthlyFactor")
                base = [ob["count"] * ob["litresPerUnitDay"] / 1000 * (mf[m] if mf else 1.0) / (1 - loss) for m in range(12)]
            else:
                base = [float(v) for v in ob["monthlyM3Day"]]
            pop = ob.get("population")
            if pop is None and per_unit:
                pop = ob.get("count")
            B = None
            if ob.get("category") in ("domestic", "municipal") and pop is not None:
                B = pop * BASIC_LITRES / 1000 / (1 - loss)
            sched = ob.get("schedule") or []
            dem, flo, raw = [], [], []
            for i, o in enumerate(days):
                s = schedule_factor(sched, o)
                raw.append(base[wm[i]] * s)
                f_ = dfac(x, i, ob.get("category"))
                v = base[wm[i]] * f_ * s
                if B is not None and f_ < 1:
                    if min(B, base[wm[i]] * s) > v:
                        diag["floor_days"] += 1
                    v = max(v, min(B, base[wm[i]] * s))
                # §2.7g: no demand before the unit's abstractionFrom (the floor is on a demand, so none either).
                if fid in abs_from and o < abs_from[fid]:
                    v = 0.0
                    raw[-1] = 0.0
                dem.append(v)
                flo.append(min(B, v) if B is not None else NAN)
            obj_dem[ob["id"]] = dem
            obj_floor[ob["id"]] = flo
            obj_raw[ob["id"]] = raw
            if B is not None:
                obj_B[ob["id"]] = B

    # The unit's abstraction demand, D (after its demand factors), and D_base before them: a full
    # allocation's factor is fitted on D_base and the demand factors apply after it (§2.12a, engine 1.70.0).
    D_fact: dict[str, list[float]] = {}
    D_base: dict[str, list[float]] = {}
    for f in farms:
        dd, db = [], []
        for i in range(n):
            v = fd[f["id"]]["Dc"][i]
            b = fd[f["id"]]["F0"][i] / fd[f["id"]]["e"]
            for ob in objs[f["id"]]:
                v += obj_dem[ob["id"]][i]
                b += obj_raw[ob["id"]][i]
            dd.append(v)
            db.append(b)
        D_fact[f["id"]] = dd
        D_base[f["id"]] = db
    for u in users:
        ud = u.get("userDemandM3Day")
        on_ = [0.0 if u["id"] in abs_from and days[i] < abs_from[u["id"]] else 1.0 for i in range(n)]
        D_base[u["id"]] = [float(ud[wm[i]]) * on_[i] if ud else 0.0 for i in range(n)]
        D_fact[u["id"]] = [float(ud[wm[i]]) * dfac(u, i) * on_[i] if ud else 0.0 for i in range(n)]

    # ---- allocations (§2.12a) -------------------------------------------
    alloc_mode = settings.get("allocationMode") or "none"
    allocs = read_allocations(model, by_id)
    ald: dict[str, dict[str, list[dict]]] = {}
    for a in allocs:
        ald.setdefault(a["nodeId"], {}).setdefault(a["waterSource"], []).append(a)
    kf: dict[str, list[float]] = {}
    fa_scaled: dict[str, list] = {}
    if alloc_mode == "fullAllocation":
        for nid, bysrc in ald.items():
            both = sorted(bysrc.get("surface", []) + bysrc.get("groundwater", []), key=lambda a: a["id"])
            # Each water year over its run days; the year a forecast tail
            # starts in over its historical days only (§2.4f). A later year,
            # all tail, is an ordinary part year.
            # (A tail that starts on 1 October starts a year with no historical
            # days: that year is a part year over its tail days.)
            tail_y = water_year(days[hist]) if 0 < hist < n and water_year(days[hist - 1]) == water_year(days[hist]) else None
            yrs: dict[int, list[int]] = {}
            for i in range(n):
                if i >= hist and water_year(days[i]) == tail_y:
                    continue
                yrs.setdefault(water_year(days[i]), []).append(i)
            fac_y: dict[int, float] = {}
            vol_y: dict[int, float] = {}
            dem_y: dict[int, float] = {}
            scaled_rows: list = []
            fa_scaled[nid] = scaled_rows
            unlicensed: set[int] = set()
            af0 = abs_from.get(nid)
            for y, idx in yrs.items():
                # §2.7g: a unit with an abstraction date is scaled on its days from then; a year wholly before it
                # asks for none: factor 0, listed with 0 m³, whatever is in force (probe development-abstraction).
                fit_idx = [i for i in idx if af0 is None or days[i] >= af0]
                if not fit_idx:
                    fac_y[y] = 0.0
                    vol_y[y] = 0.0
                    dem_y[y] = 0.0
                    continue
                # §2.12a (engine >= 1.70.0): no allocation in force on the days a year is scaled
                # on: the unit keeps its modelled demand there (factor 1), not listed as scaled.
                if not any(a["from"] <= days[i] <= a["to"] for a in both for i in fit_idx):
                    unlicensed.add(y)
                    fac_y[y] = 1.0
                    continue
                vol = 0.0
                af_ = abs_from.get(nid)
                for a in both:
                    # §2.7g: a unit with an abstraction date asks for the volume over its days from then.
                    inside = sum(1 for i in idx if a["from"] <= days[i] <= a["to"] and (af_ is None or days[i] >= af_))
                    vol += a["volume"] * inside / wy_length(y)
                tot = 0.0
                for i in idx:
                    tot += D_base[nid][i]
                fac_y[y] = vol / tot if tot > 0 else 0.0
                vol_y[y] = vol
                dem_y[y] = tot
            # The summary's rows: the demand before over every run day of the
            # year (a forecast tail's too) and the volume it was scaled to.
            ally: dict[int, list[int]] = {}
            for i in range(n):
                ally.setdefault(water_year(days[i]), []).append(i)
            for y, idx in sorted(ally.items()):
                if y in unlicensed:
                    continue
                tot = 0.0
                for i in idx:
                    tot += D_base[nid][i]
                # A year with no demand on the days it is scaled on can't be
                # scaled: the row keeps the volume registered over those days,
                # the year a forecast tail starts in too (its historical days).
                if dem_y.get(y, 0.0) > 0:
                    reg = fac_y.get(y, 0.0) * tot
                else:
                    reg = vol_y.get(y, 0.0)
                scaled_rows.append({"waterYear": y, "demandM3": tot, "registeredM3": reg})
            ks = []
            for i in range(n):
                y = water_year(days[i])
                ks.append(fac_y.get(y, 0.0))
            kf[nid] = ks
            diag["full_allocation_units"] += 1
    Dn: dict[str, list[float]] = {}
    for nid, dd in D_base.items():
        if nid in kf:
            k = kf[nid]
            if nid in fd:
                fd[nid]["F"] = [fd[nid]["F"][i] * k[i] for i in range(n)]
                fd[nid]["Dc"] = [fd[nid]["Dc"][i] * k[i] for i in range(n)]
                # Each object: its raw demand × k, then the demand factor, never below MIN(floor, raw × k).
                for ob in objs[nid]:
                    od = obj_dem[ob["id"]]
                    rw = obj_raw[ob["id"]]
                    B = obj_B.get(ob["id"])
                    x = by_id[nid]
                    for i in range(n):
                        f_ = dfac(x, i, ob.get("category"))
                        v = rw[i] * k[i] * f_
                        if B is not None and f_ < 1:
                            v = max(v, min(B, rw[i] * k[i]))
                        od[i] = v
                dn = []
                for i in range(n):
                    v = fd[nid]["Dc"][i]
                    for ob in objs[nid]:
                        v += obj_dem[ob["id"]][i]
                    dn.append(v)
                Dn[nid] = dn
            else:
                Dn[nid] = [D_fact[nid][i] * k[i] for i in range(n)]
        else:
            Dn[nid] = list(D_fact[nid])
    capped = alloc_mode == "cap"

    # ---- river abstractions beside a unit's dam (§2.7j) -------------------
    # Each demand with water source 'river' (the crops, or an enabled object) has its own pump (None = no
    # limit) and a pool (capacity > 0; it starts full; storage only from engine 1.86.0, no rain and no
    # evaporation, issue #523 B2). Its supply
    # level is its place in the unit's supply order (supply_key; the crops with 'shared'). The dam side serves
    # the other demands only.
    # ---- the crop supply table (§2.7k) ------------------------------------
    # Shares of the crop demand asked of the unit's dam side, the river (the crops' river abstraction) and
    # another unit's dam. All three None = no table (cropWaterSource); a share outside [0, 1] counts 0; shares
    # not adding up to 1 are scaled to; all on the dam or all on the river is that water source.
    tab: dict[str, dict] = {}
    one_src: dict[str, str] = {}
    for f in farms:
        raw = [f.get("cropShareDam"), f.get("cropShareRiver"), f.get("cropShareRemote")]
        if all(v is None for v in raw):
            continue
        sh = [v if v is not None and 0 <= v <= 1 else 0.0 for v in raw]
        tot = sh[0] + sh[1] + sh[2]
        if not tot > 0:
            continue
        if abs(tot - 1) > 1e-6:
            sh = [v / tot for v in sh]
        if sh[1] == 0 and sh[2] == 0:
            one_src[f["id"]] = "dam"
        elif sh[0] == 0 and sh[2] == 0:
            one_src[f["id"]] = "river"
        else:
            tab[f["id"]] = {"dam": sh[0], "river": sh[1], "remote": sh[2]}

    def crop_share(fid, src):
        """The share of the crops' demand asked of the dam side or the river (§2.7j, §2.7k)."""
        if fid in tab:
            return tab[fid][src]
        on = one_src.get(fid, by_id[fid].get("cropWaterSource"))
        return (1.0 if on == "river" else 0.0) if src == "river" else (0.0 if on == "river" else 1.0)

    # The remote shares the run can supply, in the receivers' id order: another unit with a dam, which the
    # receiver doesn't drain into along the river, the river off-takes or a remote share accepted before it.
    down = {x["id"]: x.get("downstreamNodeId") for x in nodes}
    links: dict[str, list[str]] = {x["id"]: [] for x in nodes}
    for t in model.get("transfers", []):
        if t.get("source") == "river" and t.get("enabled", True) and t["fromNodeId"] in links and t["toNodeId"] in links and t["fromNodeId"] != t["toNodeId"]:
            links[t["fromNodeId"]].append(t["toNodeId"])

    def reaches(a, b):
        seen, stack = set(), [a]
        while stack:
            k = stack.pop()
            if k == b:
                return True
            if k in seen or k is None:
                continue
            seen.add(k)
            stack.append(down.get(k))
            stack.extend(links.get(k, []))
        return False

    remote: dict[str, dict] = {}
    for fid in sorted(f for f in tab if tab[f]["remote"] > 0):
        src = by_id[fid].get("cropRemoteNodeId")
        sx = by_id.get(src) if src else None
        if sx is None or sx["kind"] != "farm" or src == fid or not sx["damCapacityM3"] > 0 or reaches(fid, src):
            continue
        links[src].append(fid)
        pc_ = by_id[fid].get("cropRemoteCapM3Day")
        remote[fid] = {"from": src, "share": tab[fid]["remote"], "cap": math.inf if pc_ is None else pc_}
    remote_into: dict[str, list[str]] = {}
    for fid in sorted(remote):
        remote_into.setdefault(remote[fid]["from"], []).append(fid)

    riv: dict[str, list[dict]] = {}
    for f in farms:
        ts = []

        def kit(pump_, pool_):
            return {"pump": math.inf if pump_ is None else pump_, "pool": pool_ if pool_ is not None and pool_ > 0 else None}

        if crop_share(f["id"], "river") > 0:
            ts.append({"key": "crops", "ob": None, "level": (1, 0), **kit(f.get("cropRiverPumpM3Day"), f.get("cropRiverPoolM3"))})
        for ob in objs[f["id"]]:
            if ob.get("waterSource") == "river":
                ts.append({"key": ob["id"], "ob": ob, "level": supply_key(ob), **kit(ob.get("riverPumpM3Day"), ob.get("riverPoolM3"))})
        if ts:
            riv[f["id"]] = ts
    pool_q = {fid: [t["pool"] or 0.0 for t in ts] for fid, ts in riv.items()}
    on_river_obj = {ob["id"] for ts in riv.values() for t in ts if t["ob"] is not None for ob in [t["ob"]]}

    # The dam side's demand: its dam-sourced demands only (the crops' abstraction, or its share of it under a
    # table, §2.7k; the objects not on the river).
    Dd: dict[str, list[float]] = {}
    for fid in sorted(set(riv) | set(tab)):
        dd = []
        for i in range(n):
            v = crop_share(fid, "dam") * fd[fid]["Dc"][i]
            for ob in objs[fid]:
                if ob["id"] not in on_river_obj:
                    v += obj_dem[ob["id"]][i]
            dd.append(v)
        Dd[fid] = dd

    def dam_dem(fid, i):
        return Dd[fid][i] if fid in Dd else Dn[fid][i]

    # ---- network (§2.5–§2.7h) -------------------------------------------
    order = network_order(nodes, model.get("transfers", []), [(r["from"], fid) for fid, r in remote.items()])
    ups: dict[str, list[str]] = {x["id"]: [] for x in nodes}
    for x in nodes:
        d = x.get("downstreamNodeId")
        if d is not None:
            ups[d].append(x["id"])
    for k in ups:
        ups[k].sort()
    outlet = next(x for x in nodes if x.get("downstreamNodeId") is None)
    upstream_set: dict[str, set[str]] = {}
    for x in topo_order(nodes):
        s = {x["id"]}
        for u in ups[x["id"]]:
            s |= upstream_set[u]
        upstream_set[x["id"]] = s

    ewr = [float(settings["ewrPragmaticM3PerDay"][m]) for m in wm]
    k_lake = settings.get("lakeEvapFactorMonthly") or [settings["lakeEvapFactor"]] * 12

    # Bed losses in the reach below each node (§2.6b): the share f clamped to [0, 1], the cap (None = none),
    # by water-year month (engine >= 1.116.0: a monthly row replaces its one value); none below the outlet, or
    # when no month has f > 0 and a cap > 0.
    def _month(row, k):
        return row[k] if k < len(row) else None

    def _frac(v):
        if v is None or v == 0:
            return 0.0
        return min(max(float(v), 0.0), 1.0) if isinstance(v, (int, float)) and math.isfinite(v) else 0.0

    def _cap(v):
        return float(v) if isinstance(v, (int, float)) and math.isfinite(v) and v >= 0 else math.inf

    reach: dict[str, list[tuple[float, float]]] = {}
    for x in nodes:
        if x.get("downstreamNodeId") is None:
            continue
        fr, cr = x.get("reachLossFracMonthly"), x.get("reachLossMaxMonthlyM3Day")
        fr = fr if isinstance(fr, list) else None
        cr = cr if isinstance(cr, list) else None
        months_ = [
            (_frac(_month(fr, k)) if fr is not None else _frac(x.get("reachLossFrac")),
             _cap(_month(cr, k)) if cr is not None else _cap(x.get("reachLossMaxM3Day")))
            for k in range(12)
        ]
        if any(f_ > 0 and c_ > 0 for f_, c_ in months_):
            reach[x["id"]] = months_

    # A unit's base-flow loss and gain (§2.6b, engine >= 1.86.0): m³/day sizes >= 0 (anything else none), units
    # only; by water-year month (engine >= 1.116.0: a monthly row replaces its one value).
    def _size(v):
        return float(v) if isinstance(v, (int, float)) and math.isfinite(v) and v >= 0 else 0.0

    baseflow: dict[str, tuple[list[float], list[float]]] = {}
    for x in nodes:
        if x["kind"] != "farm":
            continue
        lr, gr = x.get("baseflowLossMonthlyM3Day"), x.get("baseflowGainMonthlyM3Day")
        bl_ = [_size(_month(lr, k)) for k in range(12)] if isinstance(lr, list) else [_size(x.get("baseflowLossM3Day"))] * 12
        bg_ = [_size(_month(gr, k)) for k in range(12)] if isinstance(gr, list) else [_size(x.get("baseflowGainM3Day"))] * 12
        if any(v > 0 for v in bl_) or any(v > 0 for v in bg_):
            baseflow[x["id"]] = (bl_, bg_)

    def reach_loss(xid, q, m):
        f_, c_ = reach[xid][m]
        return min(c_, f_ * q) if q > 0 else 0.0

    def reach_gross(xid, v, m):
        # A reach losing the whole flow (f = 1) asks the claim plus its cap; with no cap nothing can arrive, so no gross-up.
        f_, c_ = reach[xid][m]
        if not v > 0:
            return v
        if f_ >= 1:
            return v if c_ == math.inf else v + c_
        return min(v / (1 - f_), v + c_)

    # Senior users' requirement fragmented to the farms upstream (§2.7c).
    seniors = sorted((u for u in users if u.get("userPriority", "senior") != "junior"), key=lambda u: u["id"])
    sen_y: dict[str, list[float]] = {f["id"]: [0.0] * n for f in farms}
    # What the claims' gross-ups add for each reach's bed losses (§2.6b), by the reach's upper node.
    sen_led: dict[str, list[float]] = {}
    any_senior = False
    sen_paths: list[tuple[str, str, float, list[str]]] = []
    for u in seniors:
        up_farms = sorted(f["id"] for f in farms if f["id"] in upstream_set[u["id"]])
        tot = 0.0
        for fid in up_farms:
            tot += shares.get(fid, 0.0)
        if tot <= 0:
            continue
        if any(v > 0 for v in Dn[u["id"]]):
            any_senior = True
        for fid in up_farms:
            # The reaches with bed losses between the farm and the user, nearest the user first (§2.6b).
            path = []
            k_ = fid
            while k_ != u["id"]:
                if k_ in reach:
                    path.insert(0, k_)
                k_ = by_id[k_]["downstreamNodeId"]
            for r_ in path:
                sen_led.setdefault(r_, [0.0] * n)
            sen_paths.append((u["id"], fid, shares.get(fid, 0.0) / tot, path))

    def senior_day(i):
        """The day's senior claims on the farms upstream and their reaches' gross-ups, from the users' day demand
        (a drought restriction cuts a Priority user's with its fixed %, and its claims follow, §2.7i)."""
        for _u, fid, _r, path in sen_paths:
            sen_y[fid][i] = 0.0
            for r_ in path:
                sen_led[r_][i] = 0.0
        for uid, fid, ratio, path in sen_paths:
            v = Dn[uid][i] * ratio
            for r_ in path:
                g_ = reach_gross(r_, v, wm[i])
                sen_led[r_][i] += g_ - v
                v = g_
            sen_y[fid][i] += v

    for i in range(n):
        senior_day(i)

    # Transfer rules: dam rules (§2.6) and river off-takes (§2.6a).
    rules = []
    offtakes = []
    for t in model.get("transfers", []):
        if not t.get("enabled", True):
            continue
        # Out of the catchment (engine >= 1.86.0, §2.6): toNodeId null, a dam rule from a unit only.
        if t["toNodeId"] is None:
            if t["fromNodeId"] in by_id and by_id[t["fromNodeId"]]["kind"] == "farm" and t.get("source", "dam") != "river":
                rules.append(t)
            continue
        if t["fromNodeId"] not in by_id or t["toNodeId"] not in by_id:
            continue
        if by_id[t["fromNodeId"]]["kind"] != "farm" or by_id[t["toNodeId"]]["kind"] != "farm":
            continue
        if t.get("source", "dam") == "river":
            offtakes.append(t)
        else:
            rules.append(t)
    rules.sort(key=lambda t: t["id"])
    offtakes.sort(key=lambda t: t["id"])
    ot_from: dict[str, list[dict]] = {}
    ot_into: dict[str, list[dict]] = {}
    for t in offtakes:
        ot_from.setdefault(t["fromNodeId"], []).append(t)
        ot_into.setdefault(t["toNodeId"], []).append(t)

    def rule_rate(t, o, m):
        mr = t.get("monthlyRateM3s")
        if mr:
            return mr[m]
        return t["maxRateM3s"] if cal_month(o) in (t.get("months") or []) else 0.0

    def rule_limit(t, o, m):
        rate = rule_rate(t, o, m)
        if not rate > 0:
            return 0.0
        lim = rate * 86400
        if t.get("dailyCapM3") is not None:
            lim = min(lim, t["dailyCapM3"])
        return lim

    def can_move(t):
        mr = t.get("monthlyRateM3s")
        lim_cap = t.get("dailyCapM3")
        if lim_cap is not None and lim_cap <= 0:
            return False
        if mr:
            return any(r > 0 for r in mr)
        return bool(t.get("months")) and t["maxRateM3s"] > 0

    # Pumping units per node (§2.7d): the combined capacity first, then the
    # individual boreholes in id order.
    units: dict[str, list[dict]] = {}
    units_nodam: dict[str, list[dict]] = {}
    units_dam: dict[str, list[dict]] = {}
    for x in nodes:
        if x["kind"] not in ("farm", "user"):
            continue
        lst = []
        c = x.get("boreholeCapacityM3Day")
        if c:
            rule = x.get("boreholeRule") or "supplemental"
            lst.append({
                "id": None, "cap": float(c), "annual": None,
                "mode": "emergency" if rule == "drought" else rule,
                "level": x.get("boreholeTriggerPct", 0.3) if x.get("boreholeTriggerPct") is not None else 0.3,
                "target": "direct", "d": x.get("streamDepletionFrac") or 0.0,
            })
        for b in sorted((b for b in model.get("boreholes") or [] if b.get("nodeId") == x["id"]), key=lambda b: b["id"]):
            if b.get("mode", "none") == "none":
                continue
            lst.append({
                "id": b["id"], "cap": float(b["capacityM3Day"]), "annual": b.get("annualCapM3"), "mode": b["mode"],
                "level": b.get("emergencyBelowPct", 0.3), "target": b.get("target", "direct"),
                "d": b.get("depletionFactor") or 0.0,
            })
        has_dam = x["kind"] == "farm" and x["damCapacityM3"] > 0
        for u_ in lst:
            if not has_dam:
                if u_["mode"] == "emergency":
                    u_["mode"] = "supplemental"
                u_["target"] = "direct"
        if lst:
            units[x["id"]] = lst
            # §2.7d, §2.7g: on a day its dam has no capacity, the node's units pump direct, each in its mode's step.
            # An emergency unit keeps its own step, after the supplemental ones, and its trigger reads an empty
            # dam: it runs while 0 < level x the entered capacity (the dam's level at the entered scale is 0).
            units_nodam[x["id"]] = [{**u_, "target": "direct"} for u_ in lst]
            units_dam[x["id"]] = lst
    has_bh = {x["id"] for x in nodes if x["kind"] in ("farm", "user") and (x.get("boreholeCapacityM3Day") or any(b.get("nodeId") == x["id"] for b in model.get("boreholes") or []))}

    # §2.7g: each farm's entered dam capacity and survey curve; the day loop sets the day's on the node.
    cap0 = {f["id"]: float(f["damCapacityM3"]) for f in farms}
    curve0 = {f["id"]: f.get("damCurve") for f in farms}
    kdev: dict[str, list[float]] = {}
    for f in farms:
        if not cap0[f["id"]] > 0:
            continue
        rate = f.get("damSedimentPctPerYear") or 0.0
        sv = f.get("damSurveyDate")
        sv_o = iso_to_ord(sv) if isinstance(sv, str) and _is_iso(sv) and rate else None
        ins = f.get("damInServiceFrom")
        ins_o = iso_to_ord(ins) if isinstance(ins, str) and _is_iso(ins) else None
        # A dam in service from the run's first day or before, without sediment, is the entered dam (no column).
        if sv_o is None and (ins_o is None or (days and ins_o <= days[0])):
            continue
        kdev[f["id"]] = [
            (max(0.0, 1 - rate * (o - sv_o) / 365.25) if sv_o is not None else 1.0) * (1.0 if ins_o is None or o >= ins_o else 0.0)
            for o in days
        ]
        diag["dev_dams"] += 1

    def supply_rule(x):
        # §2.7e: a trigger on a unit with no entered dam runs river first. §2.7g: on a day an entered dam has no
        # capacity a trigger stays a trigger (the day loop reads the empty dam's level), and run of river on a
        # unit with an entered dam stays river first (dense seed 8).
        r = x.get("supplyRule") or "damFirst"
        if r == "trigger" and not cap0.get(x["id"], x["damCapacityM3"]) > 0:
            return "riverFirst"
        if r == "runOfRiver" and cap0.get(x["id"], x["damCapacityM3"]) > 0:
            return "riverFirst"
        return r

    names = [
        "inflow_upstream", "runoff", "transfer", "upstream_to_dam", "upstream_below_dam", "runoff_to_dam",
        "runoff_below_dam", "diverted_to_dam", "dam_area", "rain_on_dam", "dam_evaporation", "dam_seepage",
        "supplied", "interim_storage", "dam_storage", "spill", "below_dam_not_diverted", "return_flow", "outflow",
        "balance_residual", "deficit", "ewr", "ewr_cumulative", "ewr_shortfall", "ewr_shortfall_incremental",
        "dam_seepage_lost", "dam_release", "river_abstraction", "groundwater_used", "groundwater_to_dam",
        "baseflow_depletion", "depletion_deficit", "depletion_store", "senior_requirement", "passed_for_senior",
        "offtake_out", "offtake_in", "offtake_used", "offtake_to_dam", "offtake_loss_return",
        "allocation_room_surface", "allocation_room_groundwater", "allocation_left_surface", "allocation_left_groundwater",
        "basic_needs", "remote_dam_in", "remote_dam_out", "reach_loss", "baseflow_loss", "baseflow_gain",
    ]
    col = {x["id"]: {k: [0.0] * n for k in names} for x in nodes}
    rule_vol = {t["id"]: [0.0] * n for t in rules + offtakes}
    obj_sup = {ob["id"]: [0.0] * n for lst in objs.values() for ob in lst}
    # Each river abstraction's take and pool storage (§2.7j).
    river_cols = {fid: {t["key"]: {"take": [0.0] * n, "pool": [0.0] * n} for t in ts} for fid, ts in riv.items()}
    # §2.7g: the initial level x the first day's capacity.
    storage = {f["id"]: f["damInitialPct"] * f["damCapacityM3"] * (kdev[f["id"]][0] if f["id"] in kdev and n else 1.0) for f in farms}
    # ---- drought restrictions (§2.7i) -----------------------------------
    # The rule reads the storage the day starts with, on review days, and cuts the units' parts of demand
    # (and a Priority user's by its fixed %); the unrestricted demand is kept for `demand` and `deficit`.
    drule = drought_rule(settings.get("droughtRestriction"), farms, users, by_id, cap0)
    Dn_u = {k: list(v) for k, v in Dn.items()}
    if drule is not None:
        F_u = {fid: list(fd[fid]["F"]) for fid in fd}
        Dc_u = {fid: list(fd[fid]["Dc"]) for fid in fd}
        od_u = {k: list(v) for k, v in obj_dem.items()}
        # A dam that comes into service after the run's first day is filling until it starts a day at θ (engine >= 1.70.0).
        dr_filling = set()
        for fid in kdev:
            ins = by_id[fid].get("damInServiceFrom")
            if isinstance(ins, str) and _is_iso(ins) and n and iso_to_ord(ins) > days[0]:
                dr_filling.add(fid)
        dr_level = {fid: 0 for fid in drule["units"]}
        dr_user_level = 0
        dr_col_level = [0.0] * n
        dr_cut_cols = {p_: [0.0] * n for p_ in drule["parts"]}
        dr_unit_level = {fid: [0.0] * n for fid in drule["units"]}
        dr_restricted = {fid: [0.0] * n for fid in list(drule["units"]) + list(drule["users"])}
        diag["restriction_days"] = 0
        diag["restriction_user_days"] = 0
        diag["restriction_filling_days"] = 0
    on_river = {f["id"]: False for f in farms}
    sd_store = {x["id"]: 0.0 for x in nodes}
    dd_owed = {x["id"]: 0.0 for x in nodes}
    bh_used = {x["id"]: [0.0] * len(units.get(x["id"], [])) for x in nodes}
    al_used = {(nid, s): 0.0 for nid, bysrc in ald.items() for s in bysrc}
    al_budget: dict[tuple, float] = {}
    al_capped_y: set[tuple] = set()
    lb_days: dict[tuple, dict] = {}
    sim_out = [0.0] * n
    cat_short = [0.0] * n
    ewr_share = {x["id"]: shares.get(x["id"], 0.0) for x in farms}
    use_y: dict[tuple, float] = {}

    def spend(nid, src, v):
        # §2.12a (engine >= 1.70.0): use on a day none of the source's allocations is in
        # force isn't capped and doesn't count against the year's volume.
        if not math.isfinite(room[(nid, src)][3]):
            return
        al_used[(nid, src)] += v
        k_ = (nid, src, water_year(days[i]))
        use_y[k_] = use_y.get(k_, 0.0) + v

    def noise_short(z, u):
        d = z - u
        if d <= 1e-12 * max(abs(z), abs(u)):
            return 0.0
        return -d

    def area_of(f, s0):
        cap = f["damCapacityM3"]
        curve = usable_curve(f.get("damCurve"))
        if curve:
            return curve_area(curve, s0)
        a_full = f.get("damAreaFullM2")
        if a_full is None:
            # Maaren & Moolman (1985) via Sawunyama (2013): A = 7.2 C^0.77 m² (engine >= 1.61.0).
            a_full = 7.2 * cap0[f["id"]] ** 0.77
        b = f.get("damAreaExponent", 0.7)
        # §2.7g: a dam that shrank overnight starts the day above its capacity, at its full-supply area (probe
        # development-sediment-area), and spills the rest that day.
        return (a_full * min(1.0, s0 / cap) ** b if s0 > 0 else 0.0), None

    dev_cap: dict[str, list[float]] = {fid: [0.0] * n for fid in kdev}
    for i, o in enumerate(days):
        m = wm[i]
        rf = p_used[i]
        wy = water_year(o)
        # §2.7g: the day's capacity (entered x k(t)); the survey curve's volumes x k at the same areas; dead storage,
        # the trigger and stop levels, the drought borehole's and a transfer's reserve follow it (they read it).
        for fid, ks in kdev.items():
            f = by_id[fid]
            c_ = cap0[fid] * ks[i]
            f["damCapacityM3"] = c_
            dev_cap[fid][i] = c_
            if curve0[fid]:
                f["damCurve"] = [{**r_, "volumeM3": r_["volumeM3"] * ks[i]} for r_ in curve0[fid]]
            if fid in units_nodam:
                units[fid] = units_dam[fid] if c_ > 0 else units_nodam[fid]
            if not c_ > 0:
                diag["dev_no_capacity_days"] += 1
            elif storage[fid] > c_:
                diag["dev_shrink_spill_days"] += 1
        if drule is not None:
            # §2.7i: a filling dam joins at the start of the day it holds θ of the day's capacity.
            for fid in sorted(dr_filling):
                c_ = by_id[fid]["damCapacityM3"]
                if c_ > 0 and storage[fid] / c_ >= drule["theta"]:
                    dr_filling.discard(fid)
            kind = drought_day_kind(drule, o, i == 0)
            if kind == "lift":
                dr_level = {fid: 0 for fid in drule["units"]}
                dr_user_level = 0
            elif kind == "review":
                if dr_filling:
                    diag["restriction_filling_days"] += 1

                def lvl(ids):
                    full = drought_share_level(drule, ids, storage, by_id)
                    if not any(d_ in dr_filling for d_ in ids):
                        return full
                    return min(full, drought_share_level(drule, [d_ for d_ in ids if d_ not in dr_filling], storage, by_id))

                if drule["basis"] == "own":
                    dr_level = {fid: lvl([fid] if cap0[fid] > 0 else []) for fid in drule["units"]}
                    dr_user_level = 0
                else:
                    shared = lvl(drule["dams"])
                    dr_level = {fid: shared for fid in drule["units"]}
                    dr_user_level = shared
            deepest = 0
            for fid in sorted(drule["units"]):
                L = dr_level[fid]
                deepest = max(deepest, L)
                dr_unit_level[fid][i] = L
                if L > 0:
                    cuts = drule["levels"][L - 1]["cuts"]
                    diag["restriction_days"] += 1
                    c_ = cuts.get("crops", 0.0)
                    fd[fid]["F"][i] = F_u[fid][i] * (1 - c_)
                    fd[fid]["Dc"][i] = Dc_u[fid][i] * (1 - c_)
                    v = fd[fid]["Dc"][i]
                    for ob in objs[fid]:
                        d_ = od_u[ob["id"]][i]
                        w_ = d_ * (1 - cuts.get(ob.get("category"), 0.0))
                        if ob["id"] in obj_B:
                            w_ = max(w_, min(obj_B[ob["id"]], d_))
                        obj_dem[ob["id"]][i] = w_
                        v += w_
                    Dn[fid][i] = v
                    if fid in Dd:
                        w_ = crop_share(fid, "dam") * fd[fid]["Dc"][i]
                        for ob in objs[fid]:
                            if ob["id"] not in on_river_obj:
                                w_ += obj_dem[ob["id"]][i]
                        Dd[fid][i] = w_
                dr_restricted[fid][i] = Dn[fid][i]
            dr_col_level[i] = deepest
            if drule["basis"] != "own" and dr_user_level > 0:
                for p_ in drule["parts"]:
                    dr_cut_cols[p_][i] = drule["levels"][dr_user_level - 1]["cuts"].get(p_, 0.0)
            # A Priority user's fixed % on the days its level cuts some part of a unit's demand.
            u_cut = dr_user_level > 0 and any(v_ > 0 for v_ in drule["levels"][dr_user_level - 1]["cuts"].values())
            for uid, pct in sorted(drule["users"].items()):
                if u_cut:
                    Dn[uid][i] = Dn_u[uid][i] * (1 - pct)
                    diag["restriction_user_days"] += 1
                dr_restricted[uid][i] = Dn[uid][i]
            if u_cut and drule["users"]:
                senior_day(i)
        if i == 0 or (_dt.date.fromordinal(o).month == 10 and _dt.date.fromordinal(o).day == 1):
            for k in bh_used:
                bh_used[k] = [0.0] * len(bh_used[k])
            for k in al_used:
                al_used[k] = 0.0
        # Allocation rooms at the start of the day (§2.12a).
        room = {}
        for (nid, s) in al_used:
            if not capped:
                continue
            lst = ald[nid][s]
            if (nid, s, wy) not in al_budget:
                b = 0.0
                for a in lst:
                    b += a["volume"] * overlap_days(wy, a["from"], a["to"]) / wy_length(wy)
                al_budget[(nid, s, wy)] = b
            # §2.12a (engine >= 1.70.0): a day none of the unit's allocations of the source is
            # in force on isn't capped, as a unit with no allocation of it: no room, no budget.
            if not any(a["from"] <= o <= a["to"] for a in lst):
                room[(nid, s)] = (math.inf, math.inf, math.inf, math.inf)
                continue
            al_capped_y.add((nid, s, wy))
            budget = al_budget[(nid, s, wy)]
            left = max(0.0, budget - al_used[(nid, s)])
            limit = licence_limit(lst, o)
            room[(nid, s)] = (min(left, limit), left, limit, budget)
        # Start-of-day dam terms, before the transfers' clamps (§2.7a, §2.6).
        pre = {}
        for f in farms:
            cap = f["damCapacityM3"]
            s0 = storage[f["id"]]
            if cap > 0:
                area, slope = area_of(f, s0)
                pd = rf * area / 1000
                seep = f.get("damSeepagePerDay") or 0.0
                e_raw = (k_lake[m] * apan_day[i] if apan_day[i] is not None else k_lake[m] * unit_apan.get(f["id"], apan)[m] / mdays[m]) / 1000 * area
                if slope is None:
                    b = f.get("damAreaExponent", 0.7)
                    if b > 1:
                        e_raw = min(e_raw, (1 - seep) * s0 / b)
                elif slope > 0 and area > 0 and s0 * slope / area > 1:
                    e_raw = min(e_raw, (1 - seep) * area / slope)
                sp_raw = seep * s0
            else:
                area = pd = e_raw = sp_raw = 0.0
            pre[f["id"]] = (area, pd, e_raw, sp_raw)

        def draw_bound(fid):
            """§2.6: the most the dam can be drawn for the demand today (its dam side's, §2.7j)."""
            dem = dam_dem(fid, i)
            prim = 0.0
            for k_, u_ in enumerate(units.get(fid, [])):
                if u_["mode"] == "primary" and u_["target"] == "direct":
                    prim += unit_room(u_, bh_used[fid][k_])
            g = room.get((fid, "groundwater"))
            if g is not None:
                prim = min(prim, g[0])
            v = max(0.0, dem - prim)
            s_ = room.get((fid, "surface"))
            if s_ is not None:
                v = min(v, s_[0])
            return v

        # The remote shares' asks (§2.7k), known before any unit runs: the share of the crop demand, up to the pipe
        # and, under a cap, the receiver's surface room at the start of the day. What each got is set at its source.
        rm_ask: dict[str, float] = {}
        rm_got: dict[str, float] = {}
        for fid, r_ in remote.items():
            a_ = min(r_["share"] * fd[fid]["Dc"][i], r_["cap"])
            sr_ = room.get((fid, "surface"))
            if sr_:
                a_ = min(a_, sr_[0])
            rm_ask[fid] = max(a_, 0.0)
            rm_got[fid] = 0.0

        # Dam transfers (§2.6): by priority; each rule above its own reserve.
        # What each unit's rules sent out of the catchment today: its surface use (engine-audit.md X1).
        ext_out = {f["id"]: 0.0 for f in farms}

        def recv(t):
            # A rule out of the catchment settles into its source's own outside receiver (X1).
            return t["toNodeId"] if t["toNodeId"] is not None else ("out", t["fromNodeId"])

        J = {f["id"]: 0.0 for f in farms}
        drawn = {f["id"]: 0.0 for f in farms}
        sched = {f["id"]: 0.0 for f in farms}
        # §2.6 (engine >= 1.114.0): a receiver's room left by an earlier priority today is what the next priority
        # shares; once full it has none.
        room_carry: dict[str, float] = {}
        active = []
        for t in rules:
            lim = rule_limit(t, o, m)
            if lim > 0 or rule_rate(t, o, m) > 0:
                active.append((t, lim))
        for prio in sorted({t["priority"] for t, _ in active}):
            group = [(t, lim) for t, lim in active if t["priority"] == prio]
            # Proportional rationing in rounds (engine >= 1.70.0, issue #90 Q25, §2.6): what each rule
            # still asks (its limit alone, never first cut to its source's free water or its receiver's room).
            rem = {}
            reserve = {}
            for t, lim in group:
                src = by_id[t["fromNodeId"]]
                reserve[t["id"]] = src["damCapacityM3"] * max(t.get("minStoragePct") or 0.0, src.get("damMinPct") or 0.0)
                rem[t["id"]] = lim
            # Each receiver's room. Outside the catchment (engine >= 1.86.0, §2.6) no unit receives the water:
            # its room is endless, so only the source's free water and the rule's own limit hold a rule back.
            room_left = {}
            for dst in sorted({t["toNodeId"] for t, _ in group if t["toNodeId"] is not None}):
                f = by_id[dst]
                area, pd, e_raw, sp_raw = pre[dst]
                after = storage[dst] + pd - e_raw - sp_raw
                floor_rel = 0.0
                if f["damCapacityM3"] > 0 and f.get("damReleaseRule") == "fixed" and f.get("damReleaseM3Day"):
                    # A fixed release's MIN(amount, outlet), in full (engine >= 1.70.0, issue #90 Q26).
                    outlet_c = f.get("damOutletCapacityM3Day")
                    floor_rel = max(0.0, min(f["damReleaseM3Day"][m], math.inf if outlet_c is None else outlet_c))
                rm = f["damCapacityM3"] - after + draw_bound(dst) + floor_rel - sched[dst]
                room_left[dst] = room_carry[dst] if dst in room_carry else max(0.0, rm)
            # Outside the catchment (engine-audit.md X1): each source's own receiver, whose room is its surface
            # allocation room today less a remote share it asked for and what it sent out at lower priorities;
            # endless without a cap.
            for src in sorted({t["fromNodeId"] for t, _ in group if t["toNodeId"] is None}):
                sr_ = room.get((src, "surface"))
                if sr_ is not None and math.isfinite(sr_[0]):
                    room_left[("out", src)] = max(0.0, sr_[0] - rm_ask.get(src, 0.0) - ext_out[src])
                else:
                    room_left[("out", src)] = math.inf
            full = {d for d, v in room_left.items() if not v > 0}
            vol = {t["id"]: 0.0 for t, _ in group}
            taken = {}
            while True:
                # (1) At each source, its water above each rule's reserve, in bands at the reserves, pro rata
                # to what each rule into a receiver that isn't full still asks.
                given = {t["id"]: 0.0 for t, _ in group}
                for src in sorted({t["fromNodeId"] for t, _ in group}):
                    from_src = [t for t, _ in group if t["fromNodeId"] == src and rem[t["id"]] > 0 and recv(t) not in full]
                    cur = storage[src] - drawn[src] - taken.get(src, 0.0)
                    left = {t["id"]: rem[t["id"]] for t in from_src}
                    levels = sorted({reserve[t["id"]] for t in from_src}, reverse=True)
                    if len(levels) > 1:
                        diag["band_split"] += 1
                    for level in levels:
                        band = max(0.0, cur - level)
                        cur = min(cur, level)
                        elig = [t for t in from_src if reserve[t["id"]] <= level and left[t["id"]] > 0]
                        tot = sum(left[t["id"]] for t in elig)
                        if band <= 0 or tot <= 0:
                            continue
                        for t in elig:
                            give = left[t["id"]] if tot <= band else band * left[t["id"]] / tot
                            given[t["id"]] += give
                            left[t["id"]] -= give
                # (2) Each receiver's room, pro rata to what the sources gave; a receiver given more is full.
                basis = given
                filled = False
                for dst in sorted(room_left, key=lambda d: (isinstance(d, tuple), d[1] if isinstance(d, tuple) else d)):
                    if dst in full:
                        continue
                    into = [t for t, _ in group if recv(t) == dst and rem[t["id"]] > 0]
                    tot = sum(basis[t["id"]] for t in into)
                    rm_left = room_left[dst]
                    for t in into:
                        x = min(given[t["id"]], basis[t["id"]] * rm_left / tot) if tot > rm_left else given[t["id"]]
                        x = min(x, max(0.0, storage[t["fromNodeId"]] - drawn[t["fromNodeId"]] - taken.get(t["fromNodeId"], 0.0)))
                        vol[t["id"]] += x
                        rem[t["id"]] -= x
                        taken[t["fromNodeId"]] = taken.get(t["fromNodeId"], 0.0) + x
                    if tot > rm_left:
                        diag["room_bound"] += 1
                        full.add(dst)
                        room_left[dst] = 0.0
                        filled = True
                    else:
                        room_left[dst] = rm_left - tot
                # (3) Room a source couldn't fill is offered again, while a receiver filled this round.
                if not filled:
                    break
            for dst, v in room_left.items():
                if not isinstance(dst, tuple):
                    room_carry[dst] = 0.0 if dst in full else v
            if any(vol[t["id"]] > 0 for t, _ in group):
                diag["transfer_days"] += 1
            for t, _ in group:
                v = vol[t["id"]]
                rule_vol[t["id"]][i] = v
                if v > 0 and t.get("_split_of") is not None:
                    diag["split_days"] += 1
                J[t["fromNodeId"]] -= v
                drawn[t["fromNodeId"]] += v
                # Out of the catchment: it leaves the source's dam and the model, the source's surface use (X1).
                if t["toNodeId"] is not None:
                    J[t["toNodeId"]] += v
                    sched[t["toNodeId"]] += v
                else:
                    ext_out[t["fromNodeId"]] += v

        # River off-takes (§2.6a): each rule's share of its destination's
        # need, fixed before the day runs.
        ot_need: dict[str, float] = {}
        for dst, lst in ot_into.items():
            # Σ cap over the demand-sized rules into dst (a capacity-sized one takes no share of the need).
            # A rule sized by a diversion curve (engine >= 1.113.0) takes no share of the need either.
            caps = [(t, rule_limit(t, o, m)) for t in lst if t.get("sizing", "demand") not in ("capacity", "diversionCurve")]
            tot_cap = 0.0
            for t, c in caps:
                tot_cap += c
            f = by_id[dst]
            area, pd, e_raw, sp_raw = pre[dst]
            # The room after today's step: losses clamped as the step clamps them, today's
            # dam-rule receipts counted (engine >= 1.69.0); what it sends makes no room.
            held = storage[dst] + pd + J[dst]
            e_c = min(e_raw, max(held, 0.0))
            sp_c = min(sp_raw, max(held - e_c, 0.0))
            # A fixed release's MIN(amount, outlet) in full (engine >= 1.70.0, issue #90 Q26), as a dam rule's room.
            floor_ot = 0.0
            if f["damCapacityM3"] > 0 and f.get("damReleaseRule") == "fixed" and f.get("damReleaseM3Day"):
                outlet_o = f.get("damOutletCapacityM3Day")
                floor_ot = max(0.0, min(f["damReleaseM3Day"][m], math.inf if outlet_o is None else outlet_o))
            rm_dst = max(0.0, f["damCapacityM3"] - (storage[dst] + pd + sched[dst] - e_c - sp_c) + floor_ot)
            for t, c in caps:
                # Under an allocation cap, the demand the cap still allows (§2.6a, §2.12a, engine >= 1.70.0):
                # at most the destination's surface room at the start of the day; the top-up isn't capped.
                sr_ = room.get((dst, "surface"))
                # Less what it sent out of the catchment today (X1).
                need = min(dam_dem(dst, i), max(0.0, sr_[0] - ext_out[dst]) if sr_ else math.inf) + (rm_dst if t.get("topUpDam") else 0.0)
                ot_need[t["id"]] = need * c / tot_cap if tot_cap > 0 else 0.0
        # A rule split between destinations and sized to their need (§2.6, engine >= 1.114.0): its need is the sum
        # of its pieces' needs, and each piece asks its share of it, so the split holds whatever each needs.
        split_need: dict[str, float] = {}
        for t in offtakes:
            if t.get("_split_of") is not None and t["id"] in ot_need:
                split_need[t["_split_of"]] = split_need.get(t["_split_of"], 0.0) + ot_need[t["id"]]
        for t in offtakes:
            if t.get("_split_of") in split_need and t["id"] in ot_need:
                ot_need[t["id"]] = t["_split_pct"] * split_need[t["_split_of"]]
        arrived: dict[str, list[float]] = {}
        back_to: dict[str, list[tuple[str, float]]] = {}

        # Nodes in network order (§2.7, §2.7c, §2.6a).
        U: dict[str, float] = {}
        Z: dict[str, float] = {}
        AA: dict[str, float] = {}
        ZS: dict[str, float] = {}
        NAT: dict[str, float] = {}
        for x in order:
            xid = x["id"]
            cc = col[xid]
            # The node below receives each upstream outflow less the bed losses of the reach between (§2.6b), and
            # the senior requirement as much as arrives of it; the EWR requirement Z crosses the reach as it is.
            H = 0.0
            for u in ups[xid]:
                if u in reach:
                    lost = reach_loss(u, U[u], wm[i])
                    col[u]["reach_loss"][i] = lost
                    if lost > 0:
                        diag["reach_loss_days"] += 1
                    H += U[u] - lost
                else:
                    H += U[u]
            zu = 0.0
            for u in ups[xid]:
                zu += Z[u]
            aau = 0.0
            for u in ups[xid]:
                aau += AA[u]
            zs_in = 0.0
            for u in ups[xid]:
                zs_in += ZS[u] - min(ZS[u], sen_led[u][i]) if u in sen_led else ZS[u]
            cc["inflow_upstream"][i] = H
            # The natural flow here (§2.6a, a diversion curve reading it): the runoff of this unit (before land
            # cover, base-flow and bed losses) and of every node above it; a gauge or a user adds none.
            nat_up = 0.0
            for u in ups[xid]:
                nat_up += NAT[u]
            if x["kind"] == "farm":
                nat_up += natural[i] * shares.get(xid, 0.0) if local is None else (local[xid][i] if xid in local else 0.0)
            NAT[xid] = nat_up
            if x["kind"] == "gauge":
                U[xid] = H
                Z[xid] = zu
                ZS[xid] = zs_in
                AA[xid] = noise_short(zu, H)
                cc["outflow"][i] = H
                cc["ewr_cumulative"][i] = zu
                cc["ewr_shortfall"][i] = AA[xid]
                cc["senior_requirement"][i] = zs_in
                continue
            dem = Dn[xid][i]
            sroom = room.get((xid, "surface"))
            groom = room.get((xid, "groundwater"))
            s_left = sroom[0] if sroom else math.inf
            g_left = groom[0] if groom else math.inf
            ulist = units.get(xid, [])
            used_u = bh_used[xid]
            pumped = [0.0] * len(ulist)

            def pump(k_, want_):
                nonlocal g_left
                v = max(0.0, min(unit_room(ulist[k_], used_u[k_] + pumped[k_]), want_, g_left))
                if ulist[k_]["annual"] is not None and want_ > v and v < ulist[k_]["cap"] and v < g_left:
                    diag["borehole_annual_cap_days"] += 1
                pumped[k_] += v
                g_left -= v
                return v

            if x["kind"] == "user":
                z = zu
                river = H if x.get("userPriority", "senior") != "junior" else max(0.0, H - zs_in)
                GW = 0.0
                for k_, u_ in enumerate(ulist):
                    if u_["mode"] == "primary":
                        GW += pump(k_, dem - GW)
                take = max(0.0, min(dem - GW, river, s_left))
                for k_, u_ in enumerate(ulist):
                    if u_["mode"] == "supplemental":
                        GW += pump(k_, dem - take - GW)
                G = take + GW
                diag["user_days"] += 1 if G > 0 else 0
                diag["borehole_days"] += 1 if GW > 0 else 0
                if x.get("userPriority", "senior") == "junior" and take < min(dem - GW, H) * (1 - 1e-9):
                    diag["junior_short_days"] += 1
                T = (x.get("userReturnPct") or 0.0) * G
                flow = H - take + T
                dep = deplete(x, xid, ulist, pumped, flow, sd_store, dd_owed, cc, i)
                Uo = flow - dep
                for k_ in range(len(ulist)):
                    used_u[k_] += pumped[k_]
                if sroom:
                    spend(xid, "surface", take)
                if groom:
                    spend(xid, "groundwater", GW)
                note_limit(lb_days, xid, wy, room, "surface", take, sroom, Dn_u[xid][i], Dn_u[xid][i] - G, o, ald)
                note_limit(lb_days, xid, wy, room, "groundwater", GW, groom, Dn_u[xid][i], Dn_u[xid][i] - G, o, ald)
                zs_out = max(0.0, zs_in - dem) if x.get("userPriority", "senior") != "junior" else zs_in
                for key, val in (("supplied", G), ("return_flow", T), ("outflow", Uo), ("deficit", Dn_u[xid][i] - G),
                                 ("ewr_cumulative", z), ("groundwater_used", GW)):
                    cc[key][i] = val
                AA[xid] = noise_short(z, Uo)
                cc["ewr_shortfall"][i] = AA[xid]
                cc["senior_requirement"][i] = zs_out
                U[xid] = Uo
                Z[xid] = z
                ZS[xid] = zs_out
                for s_, r_ in (("surface", sroom), ("groundwater", groom)):
                    if r_:
                        # Blank (NaN) in a water year the source isn't capped in (§2.12a, engine >= 1.70.0).
                        cc[f"allocation_room_{s_}"][i] = r_[0] if math.isfinite(r_[3]) else math.nan
                        cc[f"allocation_left_{s_}"][i] = r_[1] if math.isfinite(r_[3]) else math.nan
                continue

            # A farm (§2.7). With river abstractions (§2.7j) its dam side is asked for its dam-sourced demand only.
            dem_all = dem
            if xid in Dd:
                dem = Dd[xid][i]
            d = fd[xid]
            # What its rules sent out of the catchment today is surface use, settled first (X1).
            gx = ext_out.get(xid, 0.0)
            if gx > 0:
                s_left = max(0.0, s_left - gx)
            # The remote share (§2.7k) has arrived (its source ran first): the unit's first surface use.
            gin = rm_got.get(xid, 0.0)
            if gin > 0:
                s_left = max(0.0, s_left - gin)
            cap = x["damCapacityM3"]
            s_prev = storage[xid]
            area, pd, e_raw, sp_raw = pre[xid]
            j = J[xid]
            rule_ = supply_rule(x)
            # Per-unit rain (§2.4h): the unit's own runoff in place of natural × share.
            I = natural[i] * shares.get(xid, 0.0) if local is None else (local[xid][i] if xid in local else 0.0)
            # Land cover (§2.5a): the farm routes its natural runoff less the reduction; the runoff column is that.
            if xid in lc_red:
                I -= lc_red[xid][i]
            # The unit's base-flow loss and gain (§2.6b): Ib = I − MIN(loss, I) + gain is what its runoff brings to
            # the dam and the river; the runoff column stays I.
            Ib = I
            if xid in baseflow:
                bl_, bg_ = baseflow[xid][0][wm[i]], baseflow[xid][1][wm[i]]
                lost_bf = min(bl_, I) if I > 0 else 0.0
                Ib = I - lost_bf + bg_
                cc["baseflow_loss"][i] = lost_bf
                cc["baseflow_gain"][i] = bg_
                if lost_bf > 0 or bg_ > 0:
                    diag["baseflow_days"] += 1
            y_ewr = ewr[i] * ewr_share[xid]
            z = y_ewr + zu
            zs = sen_y[xid][i] + zs_in
            if rule_ == "runOfRiver":
                K = M = 0.0
            else:
                K = H * x["pctUpstreamToDam"]
                M = Ib * x["pctRunoffToDam"]
            L = H - K
            N = Ib - M
            dm = x.get("divertMonthlyM3Day")
            dcap = float(dm[m]) if dm else (x.get("divertCapacityM3Day") or 0.0)
            if x["pctUpstreamToDam"] >= 1:
                dcap = 0.0  # a dam on the river takes no River to dam (§2.7 row O, engine >= 1.68.0)
            O = 0.0 if rule_ == "runOfRiver" else min(dcap, L + N)
            # The senior users' pass (§2.7c): O first, then K and M pro rata.
            passed = 0.0
            need = min(zs, H + Ib)
            if L + N - O < need:
                cut = min(O, need - (L + N - O))
                O -= cut
                passed += cut
                rest = need - (L + N - O)
                if need >= H + Ib and K + M > 0:
                    # Everything passes: K and M exactly 0.
                    passed += K + M
                    K = M = 0.0
                    L, N = H, Ib
                elif rest > 0 and K + M > 0:
                    kc = rest * K / (K + M)
                    mc = rest - kc
                    K -= kc
                    M -= mc
                    L = H - K
                    N = Ib - M
                    passed += rest
            # The hands-off flow (§2.7h).
            ho = x.get("handsOffM3Day")
            keep_h = max(float(ho[m]) if ho else 0.0, z if x.get("handsOffEwr") else 0.0)
            if keep_h > 0:
                o_before = O
                if cap > 0:
                    O = min(O, max(0.0, L + N - keep_h))
                else:
                    need = min(H + Ib, keep_h)
                    if L + N - O < need:
                        cut = min(O, need - (L + N - O))
                        O -= cut
                        rest = need - (L + N - O)
                        if need >= H + Ib and K + M > 0:
                            K = M = 0.0
                            L, N = H, Ib
                        elif rest > 0 and K + M > 0:
                            kc = rest * K / (K + M)
                            mc = rest - kc
                            K -= kc
                            M -= mc
                            L = H - K
                            N = Ib - M
            if keep_h > 0 and O < o_before:
                diag["hands_off_days"] += 1
            S = L + N - O
            if cap > 0:
                E = min(e_raw, s_prev + pd + j)
                Sp = min(sp_raw, s_prev + pd + j - E)
            else:
                E = Sp = 0.0
            startd = s_prev + pd - E - Sp
            avail = startd + M + O + K + j
            dead = cap * (x.get("damMinPct") or 0.0)
            # Off-take water arriving (§2.6a): used first for the demand.
            arr_up = arr_other = 0.0
            # Summed in the rules' id order, however the sources are ordered (§6, the ordering rule).
            for t, v in sorted(arrived.get(xid, []), key=lambda tv: tv[0]["id"]):
                if t.get("topUpDam"):
                    arr_up += v
                else:
                    arr_other += v
            arrives = arr_up + arr_other
            used_off = max(0.0, min(arrives, dem, s_left))
            s_left -= used_off
            rem = dem - used_off
            # What is left of it tops up the dam from top-up rules (before the
            # release, which draws on it), else flows on below the unit.
            left_off = arrives - used_off
            to_dam = left_off * arr_up / arrives if arrives > 0 else 0.0
            passed_on = left_off - to_dam
            avail += to_dam
            # A release from the dam before irrigation (§2.7a).
            X = 0.0
            rel = x.get("damReleaseRule") or "none"
            outlet_c = x.get("damOutletCapacityM3Day")
            outlet_c = math.inf if outlet_c is None else outlet_c
            amts = x.get("damReleaseM3Day")
            pass_target = None
            if cap > 0 and rel == "passInflow":
                pass_target = float(amts[m]) if amts else z
                X = max(0.0, min(K + M + O, pass_target - S, outlet_c, avail))
            elif cap > 0 and rel == "fixed" and amts:
                X = max(0.0, min(float(amts[m]), outlet_c, avail - dead))
            avail -= X
            # The river pump's room (§2.7e).
            if rule_ in ("riverFirst", "runOfRiver"):
                on = True
            elif rule_ == "trigger":
                trig = x.get("supplyTriggerPct", 0.4)
                stop = max(trig, x.get("supplyStopPct", 0.6))
                # §2.7g: on a day with no capacity the dam's level reads 0 against the levels at the entered
                # capacity: the pump switches to the river under a trigger above 0 (probe
                # development-in-service-trigger), stays on under a stop level above 0, and under a trigger of 0
                # stays on the dam unless it was already on the river (random seed 88).
                s_lvl, c_lvl = (s_prev, cap) if cap > 0 else (0.0, cap0[xid])
                on = s_lvl < stop * c_lvl if on_river[xid] else s_lvl < trig * c_lvl
                hold = on and not s_lvl < trig * c_lvl
            else:
                on = False
            on_river[xid] = on
            pc = x.get("pumpCapacityM3Day")
            pc = math.inf if pc is None else pc
            keep = max(zs, pass_target if pass_target is not None else 0.0, keep_h)
            proom = max(0.0, min(pc, S - keep)) if on else 0.0
            # Supply order (§2.7d): primary direct, river first, dam targets, the dam, supplemental.
            GW = 0.0
            for k_, u_ in enumerate(ulist):
                if u_["mode"] == "primary" and u_["target"] == "direct":
                    GW += pump(k_, rem - GW)
            gwp = GW
            Gr = 0.0
            if rule_ in ("riverFirst", "trigger") and on:
                Gr = max(0.0, min(proom, rem - gwp, s_left))
                if rule_ == "trigger" and hold and Gr > 0:
                    diag["trigger_hold_days"] += 1
            dr = min(rem - gwp - Gr, s_left - Gr)
            GWd = 0.0
            took_dr = False
            for k_, u_ in enumerate(ulist):
                if u_["target"] != "dam":
                    continue
                hroom = cap - avail - GWd
                if u_["mode"] == "primary":
                    want_ = hroom if dr > 1e-12 * dem else 0.0
                elif u_["mode"] == "supplemental":
                    asked = dr - (avail + GWd - dead)
                    want_ = min(hroom, asked)
                else:
                    want_ = hroom if (dr > 1e-12 * dem and s_prev < u_["level"] * cap) else 0.0
                v = pump(k_, want_)
                GWd += v
                if u_["mode"] == "supplemental" and v > 0:
                    took_dr = v >= asked
            if rule_ == "runOfRiver":
                Gs = max(0.0, min(max(j, 0.0), rem - gwp, s_left))
                Gr = max(0.0, min(proom, rem - gwp - Gs, s_left - Gs))
            else:
                Gs = min(max(avail + GWd - dead, 0.0), rem - gwp - Gr, s_left - Gr)
                if took_dr:
                    Gs = dr
                Gs = max(0.0, Gs)
            for k_, u_ in enumerate(ulist):
                if u_["target"] == "direct" and u_["mode"] == "supplemental":
                    GW += pump(k_, rem - Gs - Gr - GW)
            for k_, u_ in enumerate(ulist):
                if u_["target"] == "direct" and u_["mode"] == "emergency" and (s_prev < u_["level"] * cap if cap > 0 else 0 < u_["level"] * cap0[xid]):
                    GW += pump(k_, rem - Gs - Gr - GW)
            G = min(used_off + Gs + Gr + GW, dem)
            # The demand objects' split of G (§2.7f).
            # The return flow r, a share of the water supplied, at most the losses 1 − e (model.md §2.7, engine ≥ 1.71.0).
            r_ret = x["returnFlowFraction"]
            r_ret = (1 - d["e"]) if r_ret > 1 - d["e"] + 1e-9 else max(r_ret, 0)
            if objs[xid]:
                left_g = G
                g_crop = 0.0
                # Supply order: by class, then by rank within 'first' and 'last' (engine >= 1.64.0);
                # the crops with the 'shared' objects; each level pro rata. The dam side's demands only (§2.7j).
                dam_obs = [ob for ob in objs[xid] if ob["id"] not in on_river_obj]
                keys = sorted({supply_key(ob) for ob in dam_obs} | {(1, 0)})
                classes = [
                    ([("c", None)] if key == (1, 0) and crop_share(xid, "dam") > 0 else []) + [("o", ob) for ob in dam_obs if supply_key(ob) == key]
                    for key in keys
                ]
                for cls in classes:
                    want_c = [(kind, ob, crop_share(xid, "dam") * d["Dc"][i] if kind == "c" else obj_dem[ob["id"]][i]) for kind, ob in cls]
                    tot = 0.0
                    for _, _, w_ in want_c:
                        tot += w_
                    for kind, ob, w_ in want_c:
                        g_ = w_ if left_g >= tot else (left_g * w_ / tot if tot > 0 else 0.0)
                        if kind == "c":
                            g_crop = g_
                        else:
                            obj_sup[ob["id"]][i] = g_
                    left_g = max(0.0, left_g - min(tot, left_g))
                T = r_ret * g_crop
                for ob in dam_obs:
                    r_ = 0.0 if ob.get("destination") == "external" else (ob.get("returnPct") or 0.0)
                    T += r_ * obj_sup[ob["id"]][i]
                # basic_needs: Σ MIN(B_k, o_k) on the day's final demand (after a full allocation's factor).
                bn = 0.0
                for ob in objs[xid]:
                    if ob["id"] in obj_B:
                        bn += min(obj_B[ob["id"]], obj_dem[ob["id"]][i])
                cc["basic_needs"][i] = bn
            else:
                T = r_ret * G
            if gin > 0:
                T += r_ret * gin
            P = avail + GWd - Gs
            # Other units' remote shares from this dam (§2.7k): after its own dam side and release, from the storage
            # above dead storage, before the spill, pro rata to the asks (summed in the receivers' id order).
            xr = 0.0
            if xid in remote_into:
                ask_t = 0.0
                for fid in remote_into[xid]:
                    ask_t += rm_ask[fid]
                if ask_t > 0 and cap > 0:
                    xr = min(ask_t, max(P - dead, 0.0))
                    for fid in remote_into[xid]:
                        rm_got[fid] = rm_ask[fid] if xr >= ask_t else rm_ask[fid] * xr / ask_t
                P -= xr
            Q = min(P, cap)
            R = max(P - cap, 0.0)
            ret = x.get("damSeepageReturnPct", 1)
            if ret is None:
                ret = 1
            flow = R + S - Gr + T + Sp * ret + X + passed_on
            # River abstractions beside the dam (§2.7j): from the flow passing the dam (spill, release and
            # returned seepage too, not the return flows) above the unit pump's keep, by supply level, the
            # flow first and then each one's own pool; the pools refill last from the flow left.
            g_riv = 0.0
            pool_chg = 0.0
            if xid in riv:
                ts = riv[xid]
                past = R + S - Gr + Sp * ret + X + passed_on
                free = max(0.0, past - keep)
                # Under a cap they share what the remote share, the draws and its rules out of the catchment
                # left (X1: water sent out is surface use, settled before the unit's own sources, §2.12a).
                rroom = (sroom[0] if sroom else math.inf) - gx - gin - (G - GW)
                q = pool_q[xid]
                # A pool is storage only (engine ≥ 1.86.0): it starts the day holding what it ended the last with.
                held = list(q)
                want_t = [crop_share(xid, "river") * d["Dc"][i] if t["ob"] is None else obj_dem[t["ob"]["id"]][i] for t in ts]
                got = [0.0] * len(ts)
                left_p = [t["pump"] for t in ts]
                from_flow = 0.0
                for lvl in sorted({t["level"] for t in ts}):
                    idx = [a for a, t in enumerate(ts) if t["level"] == lvl]
                    w = {a: max(0.0, min(want_t[a], left_p[a])) for a in idx}
                    tot = sum(w.values())
                    if not tot > 0 or not rroom > 0:
                        continue
                    ff = min(tot, free, rroom)
                    for a in idx:
                        v = w[a] * ff / tot
                        got[a] += v
                        left_p[a] -= v
                        w[a] -= v
                    free = max(0.0, free - ff)
                    rroom -= ff
                    from_flow += ff
                    pw = sum(min(w[a], held[a]) for a in idx if ts[a]["pool"])
                    if pw > 0 and rroom > 0:
                        g_ = min(1.0, rroom / pw)
                        dr_ = 0.0
                        for a in idx:
                            if ts[a]["pool"]:
                                v = min(w[a], held[a]) * g_
                                got[a] += v
                                held[a] = max(0.0, held[a] - v)
                                dr_ += v
                        rroom -= dr_
                rsum = sum(max(0.0, t["pool"] - held[a]) for a, t in enumerate(ts) if t["pool"])
                refill = 0.0
                if rsum > 0 and free > 0:
                    g_ = min(1.0, free / rsum)
                    for a, t in enumerate(ts):
                        if t["pool"]:
                            v = max(0.0, t["pool"] - held[a]) * g_
                            held[a] += v
                            refill += v
                back_r = 0.0
                for a, t in enumerate(ts):
                    g_riv += got[a]
                    if t["ob"] is None:
                        back_r += r_ret * got[a]
                    else:
                        obj_sup[t["ob"]["id"]][i] = got[a]
                        r_ = 0.0 if t["ob"].get("destination") == "external" else (t["ob"].get("returnPct") or 0.0)
                        back_r += r_ * got[a]
                    cc_t = river_cols[xid][t["key"]]
                    cc_t["take"][i] = got[a]
                    if t["pool"]:
                        pool_chg += held[a] - q[a]
                        q[a] = held[a]
                        cc_t["pool"][i] = held[a]
                T += back_r
                flow = max(0.0, past - from_flow - refill) + T
                diag["river_take_days"] += 1 if g_riv > 0 else 0
            dep = deplete(x, xid, ulist, pumped, flow, sd_store, dd_owed, cc, i)
            U0 = flow - dep
            lost = Sp * (1 - ret)
            for k_ in range(len(ulist)):
                used_u[k_] += pumped[k_]
            if sroom:
                spend(xid, "surface", G - GW + g_riv + gin + gx)
            if groom:
                spend(xid, "groundwater", GW + GWd)
            # The unit's whole use, demand and shortfall: its river abstractions' too (§2.7j).
            # What the unit got in all (§2.7k: with the remote share), at most its demand under a table.
            g_all = G + g_riv + gin
            if xid in tab:
                g_all = min(g_all, dem_all)
            note_limit(lb_days, xid, wy, room, "surface", G - GW + g_riv + gin + gx, sroom, Dn_u[xid][i], Dn_u[xid][i] - g_all, o, ald)
            note_limit(lb_days, xid, wy, room, "groundwater", GW + GWd, groom, Dn_u[xid][i], Dn_u[xid][i] - g_all, o, ald)
            # Off-takes from this unit (§2.6a), by priority.
            taken = 0.0
            ots = [t for t in ot_from.get(xid, []) if rule_limit(t, o, m) > 0]
            for prio in sorted({t["priority"] for t in ots}):
                grp = [t for t in ots if t["priority"] == prio]
                wants = {}
                keeps = {}
                for t in grp:
                    hk = t.get("handsOffM3Day")
                    # Engine >= 1.70.0 (issue #90 Q27): the source dam's pass-inflow target is kept too.
                    keep_k = max(zs, pass_target if pass_target is not None else 0.0, hk if hk is not None else 0.0, z if t.get("handsOffEwr") else 0.0)
                    keeps[t["id"]] = keep_k
                    lim = rule_limit(t, o, m)
                    # Asks MIN(capacity, need share), never capped at the flow above its keep (engine >= 1.70.0,
                    # issue #90 Q25); the bands keep it above its keep.
                    v = lim
                    if t.get("sizing", "demand") == "diversionCurve":
                        # Its share of the river here, read at that flow or at the natural flow here (§2.6a); this
                        # month's curve (engine >= 1.114.0), and in a month without one up to its capacity.
                        dcs = diversion_curves(t)
                        dc = None if dcs is None else dcs[m]
                        if dcs is None:
                            v = 0.0
                        elif dc is not None:
                            v = min(v, diversion_share(dc, NAT[xid] if dc[4] else U0) * U0) if U0 > 0 else 0.0
                    elif t.get("sizing", "demand") != "capacity":
                        v = min(v, ot_need.get(t["id"], 0.0) / (1 - (t.get("lossPct") or 0.0)))
                    wants[t["id"]] = max(0.0, v)
                # Shared in bands at the rules' keeps (§2.6a): the flow between two successive keeps, highest
                # first, goes to the rules keeping that much or less, pro rata to what each still wants.
                act = sorted((tid for tid in wants if wants[tid] > 0), key=lambda tid: (-keeps[tid], tid))
                vs = {tid: 0.0 for tid in wants}
                top = U0 - taken
                jb = 0
                while jb < len(act):
                    floor = keeps[act[jb]]
                    band = max(0.0, top - floor)
                    tot = sum(wants[tid] for tid in act[jb:])
                    if tot > band:
                        for tid in act[jb:]:
                            g_ = wants[tid] * band / tot
                            vs[tid] += g_
                            wants[tid] -= g_
                    else:
                        for tid in act[jb:]:
                            vs[tid] += wants[tid]
                        break
                    top = min(top, floor)
                    while jb < len(act) and keeps[act[jb]] == floor:
                        jb += 1
                for t in grp:
                    v = vs[t["id"]]
                    rule_vol[t["id"]][i] = v
                    if v > 0 and t.get("_split_of") is not None:
                        diag["split_days"] += 1
                    if v > 0 and t.get("sizing") == "diversionCurve" and isinstance(t.get("monthlyDiversion"), list):
                        diag["formula_month_days" if t["monthlyDiversion"][m] is not None else "maximum_month_days"] += 1
                    taken += v
                    lp = t.get("lossPct") or 0.0
                    arrived.setdefault(t["toNodeId"], []).append((t, v * (1 - lp)))
                    rp = t.get("lossReturnPct") or 0.0
                    if rp > 0:
                        rn = t.get("lossReturnNodeId") or xid
                        back_to.setdefault(rn, []).append((t["id"], v * lp * rp))
            back = 0.0
            for _, bv in sorted(back_to.get(xid, [])):
                back += bv
            Uo = U0 - taken + back
            V = (H + Ib + j + pd + GW + GWd + arrives + back + gin) - (g_all - T) - E - (Q - s_prev) - Uo - dep - lost - taken - pool_chg - xr
            aa = noise_short(z, Uo)
            ab = min(aa - aau, 0.0)
            for key, val in (
                ("runoff", I), ("transfer", j), ("upstream_to_dam", K), ("upstream_below_dam", L),
                ("runoff_to_dam", M), ("runoff_below_dam", N), ("diverted_to_dam", O), ("dam_area", area),
                ("rain_on_dam", pd), ("dam_evaporation", E), ("dam_seepage", Sp), ("supplied", g_all),
                ("interim_storage", P), ("dam_storage", Q), ("spill", R), ("below_dam_not_diverted", S),
                ("return_flow", T), ("outflow", Uo), ("balance_residual", V), ("deficit", Dn_u[xid][i] - g_all), ("ewr", y_ewr),
                ("ewr_cumulative", z), ("ewr_shortfall", aa), ("ewr_shortfall_incremental", ab),
                ("dam_seepage_lost", lost), ("dam_release", X), ("river_abstraction", Gr), ("groundwater_used", GW),
                ("groundwater_to_dam", GWd), ("senior_requirement", zs), ("passed_for_senior", passed),
                ("offtake_out", taken), ("offtake_in", arrives), ("offtake_used", used_off), ("offtake_to_dam", to_dam),
                ("offtake_loss_return", back), ("remote_dam_in", gin), ("remote_dam_out", xr),
            ):
                cc[key][i] = val
            for s_, r_ in (("surface", sroom), ("groundwater", groom)):
                if r_:
                    # Blank (NaN) in a water year the source isn't capped in (§2.12a, engine >= 1.70.0).
                    cc[f"allocation_room_{s_}"][i] = r_[0] if math.isfinite(r_[3]) else math.nan
                    cc[f"allocation_left_{s_}"][i] = r_[1] if math.isfinite(r_[3]) else math.nan
            if cap > 0 and G < dem and avail > 0 and avail <= dead + 1e-9 * cap:
                diag["dead_storage_days"] += 1
            if R > 0 and cap > 0:
                diag["spill_days"] += 1
            diag["borehole_days"] += 1 if GW + GWd > 0 else 0
            diag["borehole_to_dam_days"] += 1 if GWd > 0 else 0
            diag["offtake_days"] += 1 if taken > 0 else 0
            diag["offtake_return_days"] += 1 if back > 0 else 0
            diag["senior_pass_days"] += 1 if passed > 0 else 0
            diag["river_pump_days"] += 1 if Gr > 0 else 0
            diag["release_days"] += 1 if X > 0 else 0
            diag["curve_days"] += 1 if cap > 0 and area > 0 and usable_curve(x.get("damCurve")) else 0
            diag["divert_by_month_days"] += 1 if x.get("divertMonthlyM3Day") and O > 0 else 0
            if objs[xid] and any(obj_sup[ob["id"]][i] < obj_dem[ob["id"]][i] * (1 - 1e-9) for ob in objs[xid]):
                diag["object_shortage_days"] += 1
            storage[xid] = Q
            U[xid] = Uo
            Z[xid] = z
            AA[xid] = aa
            ZS[xid] = zs
        sim_out[i] = U[outlet["id"]]
        cat_short[i] = noise_short(ewr[i], sim_out[i])

    put(None, "simulated_outflow", sim_out)
    diag["depletion_owed_days"] = sum(1 for x in nodes for v in col[x["id"]]["depletion_deficit"] if v > 0)
    diag["cap_bound_days"] = sum(r["days"] for r in lb_days.values())
    put(None, "ewr", ewr)
    put(None, "ewr_shortfall", cat_short)
    if drule is not None:
        # §2.7i outputs: the level in force (under `own` the deepest any unit is at), the day's cut per part under a
        # shared basis, each cut unit's (and Priority user's with a %) restricted demand, a unit's level under `own`.
        put(None, "restriction_level", dr_col_level)
        if drule["basis"] != "own":
            for p_ in drule["parts"]:
                put(None, f"restriction_cut@{p_}", dr_cut_cols[p_])
        for nid, vals in dr_restricted.items():
            put(nid, "restricted_demand", vals)
        if drule["basis"] == "own":
            for fid, vals in dr_unit_level.items():
                put(fid, "restriction_level", vals)

    # §2.7g: the day loop is done; the nodes get their entered capacity and curve back (what follows is structural).
    for fid in kdev:
        by_id[fid]["damCapacityM3"] = cap0[fid]
        by_id[fid]["damCurve"] = curve0[fid]
        if fid in units_dam:
            units[fid] = units_dam[fid]

    # ---- EWR attribution (§2.7b, §2.7c, §2.6a) ----------------------------
    sites = [(None, outlet["id"])] + [
        (x["id"], x["id"])
        for x in sorted(nodes, key=lambda x: x["id"])
        if x["kind"] == "gauge" and x.get("ewrSite", True) is not False and x["id"] != outlet["id"]
    ]
    contrib = sorted(x["id"] for x in nodes if x["kind"] in ("farm", "user"))
    depth = {}
    for x in reversed(topo_order(nodes)):
        dn = x.get("downstreamNodeId")
        depth[x["id"]] = 0 if dn is None else depth[dn] + 1
    charge = {f: [0.0] * n for f in contrib}
    site_index = {site_node: k for k, (_, site_node) in enumerate(sites)}
    n_sites_above = {f: sum(1 for _, sn in sites if f in upstream_set[sn]) for f in contrib}
    binding = {f: [NAN] * n for f in contrib if n_sites_above[f] >= 2 and by_id[f]["kind"] == "farm"}
    charge_irr = {f: [0.0] * n for f in contrib}
    site_series = {}
    for site_key, site_node in sites:
        members = [f for f in contrib if f in upstream_set[site_node]]
        site_series[site_key] = (members, [0.0] * n, [0.0] * n)
    legs = []  # (from, to, volume series): the internal legs a site may count
    for t in rules:
        # A rule out of the catchment is never internal to a site: an export, charged to its source.
        if t["toNodeId"] is not None:
            legs.append((t["fromNodeId"], t["toNodeId"], rule_vol[t["id"]], None))
    for t in offtakes:
        legs.append((t["fromNodeId"], t["toNodeId"], rule_vol[t["id"]], None))
        lp = t.get("lossPct") or 0.0
        rp = t.get("lossReturnPct") or 0.0
        if lp > 0 and rp > 0:
            rn = t.get("lossReturnNodeId") or t["fromNodeId"]
            legs.append((t["fromNodeId"], rn, [v * lp * rp for v in rule_vol[t["id"]]], t["toNodeId"]))
    # A remote share (§2.7k) moves water from the supplying unit to the receiving one, as a transfer does.
    for fid, r_ in sorted(remote.items()):
        legs.append((r_["from"], fid, col[fid]["remote_dam_in"], None))
    for i in range(n):
        best: dict[str, tuple] = {}
        for site_key, site_node in sites:
            members, charged_s, natural_s = site_series[site_key]
            if site_key is None:
                short = -cat_short[i]
            else:
                short = -col[site_node]["ewr_shortfall"][i]
            mset = set(members)
            jint = {f: 0.0 for f in members}
            for a, b, vol, dst in legs:
                v = vol[i]
                if dst is not None:
                    # A canal seepage leg (§2.6a): into its return unit, from
                    # the destination when that is upstream of the site too.
                    if b not in mset:
                        continue
                    a = dst if dst in mset else a
                    if a not in mset:
                        continue
                    jint[a] -= v
                    jint[b] += v
                    continue
                if a in mset and b in mset:
                    jint[a] -= v
                    jint[b] += v
            imp = {}
            for f in members:
                cc = col[f]
                # A unit's base-flow loss and gain (§2.6b) are the land's, not its use: e reads the runoff after them.
                ib_f = cc["runoff"][i] - cc["baseflow_loss"][i] + cc["baseflow_gain"][i]
                e_f = cc["inflow_upstream"][i] + ib_f + jint[f] - cc["outflow"][i]
                scale = max(abs(cc["inflow_upstream"][i]), abs(ib_f), abs(cc["outflow"][i]), abs(jint[f]))
                imp[f] = e_f if e_f > 1e-12 * scale else 0.0
            members_sorted = sorted(members, key=lambda f: (-depth[f], f))
            E_s = 0.0
            for f in members_sorted:
                E_s += imp[f]
            dstar = min(short, E_s)
            charged_s[i] = -dstar if dstar > 0 else 0.0
            natural_s[i] = -(short - dstar) if short - dstar > 0 else 0.0
            for f in members:
                a = dstar * imp[f] / E_s if E_s > 0 and dstar > 0 else 0.0
                sd = depth[site_node]
                cur = best.get(f)
                if cur is None or a > cur[0] + 1e-9 or (abs(a - cur[0]) <= 1e-9 and sd < cur[1]):
                    best[f] = (a, sd, imp[f], site_index[site_node])
        if any(b[0] > 0 for b in best.values()):
            diag["charge_days"] += 1
        for f, (a, _, e_bind, site_k) in best.items():
            if a <= 0:
                continue
            if f in binding:
                binding[f][i] = float(site_k)
                diag["multi_site_charge_days"] += 1
            G = col[f]["supplied"][i]
            T = col[f]["return_flow"][i]
            c = G - T
            o_ = e_bind - c
            den = c + max(o_, 0.0)
            a_irr = a * c / den if den > 0 else 0.0
            charge[f][i] = -a
            charge_irr[f][i] = -a_irr

    # ---- the take at the river intake (§2.12, engine >= 1.82.0) -----------
    # A farm whose dam is beside the river: a dam, not run of river, River to dam above 0 (or by month) or a
    # top-up off-take into it, and none of the upstream inflow into the dam. Its take each day is River to dam
    # plus the top-up into the dam, less that day's spill at most that diversion, plus the river water used
    # directly and the water a dam on the river gave it (a dam rule, a remote share). A unit given water by a
    # dam beside the river stores that water (received_at_intake).
    def at_intake(f):
        if f["kind"] != "farm" or not f["damCapacityM3"] > 0 or supply_rule(f) == "runOfRiver" or f["pctUpstreamToDam"] != 0:
            return False
        dm_ = f.get("divertMonthlyM3Day")
        if (f.get("divertCapacityM3Day") or 0.0) > 0 or (dm_ and any(v > 0 for v in dm_)):
            return True
        return any(t.get("topUpDam") for t in ot_into.get(f["id"], []))

    intake_ids = {f["id"] for f in farms if at_intake(f)}
    given: dict[tuple, list] = {}
    for t in rules:
        if t["toNodeId"] is not None and t["fromNodeId"] != t["toNodeId"] and can_move(t):
            given.setdefault((t["toNodeId"], t["fromNodeId"] in intake_ids), []).append(rule_vol[t["id"]])
    for fid in sorted(remote):
        given.setdefault((fid, remote[fid]["from"] in intake_ids), []).append(col[fid]["remote_dam_in"])
    intake_take: dict[str, list] = {}
    received: dict[str, list] = {}
    for f in farms:
        fid = f["id"]
        cc = col[fid]
        if fid in intake_ids:
            direct = [cc["river_abstraction"], cc["offtake_used"]] + [river_cols[fid][t["key"]]["take"] for t in riv.get(fid, [])]
            other = given.get((fid, False), [])
            vals = []
            for i in range(n):
                dv = cc["diverted_to_dam"][i] + cc["offtake_to_dam"][i]
                vals.append(dv - min(cc["spill"][i], dv) + sum(x[i] for x in direct) + sum(x[i] for x in other))
            intake_take[fid] = vals
        else:
            # On every unit such a dam can give water to (a rule that can move water, a remote share), whatever it gave.
            got = given.get((fid, True), [])
            if got:
                received[fid] = [sum(x[i] for x in got) for i in range(n)]

    # ---- write the node series ------------------------------------------
    for x in nodes:
        xid = x["id"]
        cc = col[xid]
        extra = []
        if xid in has_bh:
            extra += ["groundwater_used", "baseflow_depletion", "depletion_deficit", "depletion_store"]
            if any(u_["target"] == "dam" for u_ in units.get(xid, [])):
                extra.append("groundwater_to_dam")
        for s_ in ("surface", "groundwater"):
            if capped and (xid, s_) in al_used:
                extra.append(f"allocation_room_{s_}")
                if any(a["months"] or a["rate"] is not None for a in ald[xid][s_]):
                    extra.append(f"allocation_left_{s_}")
        if xid in kf:
            put(xid, "allocation_demand_factor", kf[xid])
        if any_senior:
            extra.append("senior_requirement")
        if xid in reach:
            put(xid, "reach_loss", cc["reach_loss"])
        if xid in sen_led:
            put(xid, "senior_reach_loss", sen_led[xid])
        if xid in baseflow:
            if any(v > 0 for v in baseflow[xid][0]):
                put(xid, "baseflow_loss", cc["baseflow_loss"])
            if any(v > 0 for v in baseflow[xid][1]):
                put(xid, "baseflow_gain", cc["baseflow_gain"])
        if x["kind"] == "farm":
            d = fd[xid]
            put(xid, "gross_demand", d["gross"])
            put(xid, "effective_rain", d["eff"])
            put(xid, "soil_water", d["soil"])
            put(xid, "crop_requirement", F_u[xid] if drule is not None else d["F"])
            put(xid, "demand", Dn_u[xid])
            base = names[: names.index("dam_seepage_lost") + 1]
            for k in base:
                put(xid, k, cc[k])
            if x["damCapacityM3"] > 0 and (x.get("damReleaseRule") or "none") != "none":
                put(xid, "dam_release", cc["dam_release"])
            if supply_rule(x) != "damFirst" or (x.get("supplyRule") or "damFirst") != "damFirst":
                put(xid, "river_abstraction", cc["river_abstraction"])
            if any_senior:
                extra.append("passed_for_senior")
            if xid in ot_from:
                extra += ["offtake_out"]
            if xid in ot_into:
                extra += ["offtake_in", "offtake_used", "offtake_to_dam"]
            if any((t.get("lossReturnNodeId") or t["fromNodeId"]) == xid and (t.get("lossReturnPct") or 0) > 0 for t in offtakes):
                extra.append("offtake_loss_return")
            if any(ob["id"] in obj_B for ob in objs[xid]):
                extra.append("basic_needs")
            # The remote share (§2.7k): on a receiving unit, and on a unit whose dam supplies one.
            if xid in remote:
                extra.append("remote_dam_in")
            if xid in remote_into:
                extra.append("remote_dam_out")
            if xid in intake_take:
                put(xid, "intake_take", intake_take[xid])
            if xid in received:
                put(xid, "received_at_intake", received[xid])
            for ob in objs[xid]:
                put(xid, f"object_demand@{ob['id']}", od_u[ob["id"]] if drule is not None else obj_dem[ob["id"]])
                put(xid, f"object_supplied@{ob['id']}", obj_sup[ob["id"]])
            for t in riv.get(xid, []):
                c_ = river_cols[xid][t["key"]]
                put(xid, f"river_take@{t['key']}", c_["take"])
                if t["pool"]:
                    put(xid, f"river_pool@{t['key']}", c_["pool"])
            for k in extra:
                put(xid, k, cc[k])
            if xid in lc_red:
                put(xid, "landcover_reduction", lc_red[xid])
            if xid in dev_cap:
                put(xid, "dam_capacity", dev_cap[xid])
            put(xid, "ewr_charge", charge[xid])
            put(xid, "ewr_charge_irrigation", charge_irr[xid])
            if xid in binding:
                put(xid, "ewr_binding_site", binding[xid])
        elif x["kind"] == "user":
            put(xid, "demand", Dn_u[xid])
            for k in ("inflow_upstream", "supplied", "deficit", "outflow", "return_flow", "ewr_cumulative", "ewr_shortfall"):
                put(xid, k, cc[k])
            for k in extra:
                put(xid, k, cc[k])
            put(xid, "ewr_charge", charge[xid])
            if xid in binding:
                put(xid, "ewr_binding_site", binding[xid])
        else:
            for k in ("inflow_upstream", "outflow", "ewr_cumulative", "ewr_shortfall"):
                put(xid, k, cc[k])
            if any_senior:
                put(xid, "senior_requirement", cc["senior_requirement"])
    for site_key, _ in sites:
        _, charged_s, natural_s = site_series[site_key]
        put(site_key, "ewr_charged", charged_s)
        put(site_key, "ewr_natural", natural_s)
    for t in rules + offtakes:
        if can_move(t):
            put(t["fromNodeId"], f"transfer_rule@{t['id']}", rule_vol[t["id"]])

    # RunSummary.allocations' run-dependent parts (§2.12a): per capped unit and
    # source the years the cap bound (capReached) and the days the limit held
    # use back (limitBound); per scaled unit the demand and volume per year.
    summary: dict = {}
    if capped:
        for (nid, s_, wy), budget in sorted(al_budget.items()):
            ent = summary.setdefault((nid, s_), {"capReached": [], "limitBound": []})
            used_ = use_y.get((nid, s_, wy), 0.0)
            if (nid, s_, wy) in al_capped_y and used_ >= budget - 1e-9 * budget:
                ent["capReached"].append({"waterYear": wy, "budgetM3": budget, "usedM3": used_})
            row = lb_days.get((nid, s_, wy))
            if row:
                ent["limitBound"].append({"waterYear": wy, **row})
    elif fa_scaled:
        for nid, rows_ in fa_scaled.items():
            summary[(nid, "scaled")] = sorted(rows_, key=lambda r: r["waterYear"])
    return {"startDate": ord_to_iso(start), "endDate": ord_to_iso(end), "days": n, "series": out, "diag": diag,
            "summary": summary}


# --------------------------------------------------------------------------
# Helpers for the network (§2.7a curves, §2.7d boreholes, §2.7f schedules,
# §2.12a allocations, §2.6a off-take order)
# --------------------------------------------------------------------------

BASIC_LITRES = 25


def _is_iso(s: str) -> bool:
    try:
        _dt.date.fromisoformat(s)
        return len(s) == 10
    except ValueError:
        return False


def wy_length(y: int) -> int:
    return (_dt.date(y + 1, 10, 1) - _dt.date(y, 10, 1)).days


def overlap_days(y: int, a: int, b: int) -> int:
    lo = max(a, _dt.date(y, 10, 1).toordinal())
    hi = min(b, _dt.date(y + 1, 9, 30).toordinal())
    return max(0, hi - lo + 1)


def easter(y: int) -> int:
    """Western (Gregorian) Easter Sunday, the anonymous Gregorian algorithm."""
    a = y % 19
    b, c = divmod(y, 100)
    d, e = divmod(b, 4)
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i, k = divmod(c, 4)
    l_ = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l_) // 451
    month = (h + l_ - 7 * m + 114) // 31
    day = (h + l_ - 7 * m + 114) % 31 + 1
    return _dt.date(y, month, day).toordinal()


def window_covers(w: dict, o: int) -> bool:
    d = _dt.date.fromordinal(o)
    wd = w.get("weekdays")
    if wd and d.isoweekday() not in wd:
        return False
    span = w.get("span")
    if span == "always":
        return True
    if span == "range":
        return iso_to_ord(w["from"]) <= o <= iso_to_ord(w["to"])
    if span == "yearly":
        fm, fdy = (int(v) for v in w["from"].split("-"))
        tm, tdy = (int(v) for v in w["to"].split("-"))
        md = (d.month, d.day)
        if (fm, fdy) <= (tm, tdy):
            return (fm, fdy) <= md <= (tm, tdy)
        return md >= (fm, fdy) or md <= (tm, tdy)
    if span == "easter":
        e = easter(d.year)
        return e + w["easterFrom"] <= o <= e + w["easterTo"]
    return False


def supply_key(ob: dict) -> tuple[int, int]:
    """A demand object's place in its unit's supply order (§2.7f): its class,
    then its rank within 'first' or 'last' (a whole number 1-99; none = 1,
    engine >= 1.64.0). A 'shared' object goes with the crops, (1, 0)."""
    p = ob.get("priority", "shared")
    if p == "first":
        return (0, object_rank(ob))
    if p == "last":
        return (2, object_rank(ob))
    return (1, 0)


def object_rank(ob: dict) -> int:
    r = ob.get("rank")
    if isinstance(r, (int, float)) and not isinstance(r, bool) and math.isfinite(r) and r == int(r) and 1 <= r <= 99:
        return int(r)
    return 1


def schedule_factor(sched: list, o: int) -> float:
    f = 1.0
    for w in sched:
        if window_covers(w, o):
            f = float(w["factor"])
    return f


def usable_curve(rows):
    if not rows or len(rows) < 2 or len(rows) > 200:
        return None
    pts = sorted(rows, key=lambda r: r["volumeM3"])
    for r in pts:
        for k in ("levelM", "areaM2", "volumeM3"):
            if not isinstance(r.get(k), (int, float)) or not math.isfinite(r[k]):
                return None
        if r["areaM2"] < 0 or r["volumeM3"] < 0:
            return None
    for a, b in zip(pts, pts[1:]):
        if not b["volumeM3"] > a["volumeM3"] or b["levelM"] < a["levelM"] or b["areaM2"] < a["areaM2"]:
            return None
    if not any(r["areaM2"] > 0 for r in pts):
        return None
    return pts


def curve_area(pts, s0):
    """Area (m²) at storage s0 and the segment's slope dA/dV (None above the top)."""
    if s0 <= 0:
        return 0.0, None
    prev_v, prev_a = 0.0, 0.0
    if s0 < pts[0]["volumeM3"]:
        v1, a1 = pts[0]["volumeM3"], pts[0]["areaM2"]
        slope = (a1 - prev_a) / (v1 - prev_v)
        return prev_a + slope * (s0 - prev_v), slope
    for a, b in zip(pts, pts[1:]):
        if s0 <= b["volumeM3"]:
            slope = (b["areaM2"] - a["areaM2"]) / (b["volumeM3"] - a["volumeM3"])
            return a["areaM2"] + slope * (s0 - a["volumeM3"]), slope
    return pts[-1]["areaM2"], 0.0


def unit_room(u: dict, used: float) -> float:
    room = u["cap"]
    if u["annual"] is not None:
        room = min(room, u["annual"] - used)
    return max(0.0, room)


def deplete(x, xid, ulist, pumped, flow, sd_store, dd_owed, cc, i):
    """§2.7d: the lagged stream depletion taken from the flow leaving the node."""
    if not ulist and not sd_store[xid] and not dd_owed[xid]:
        return 0.0
    add = 0.0
    for u_, p in zip(ulist, pumped):
        add += u_["d"] * p
    sd = sd_store[xid] + add
    k = x.get("streamDepletionLagDays") or 0
    alpha = 1.0 if k == 0 else 1 - math.exp(-1 / k)
    due = alpha * sd
    sd -= due
    dep = min(dd_owed[xid] + due, max(0.0, flow))
    dd_owed[xid] = dd_owed[xid] + due - dep
    sd_store[xid] = sd
    cc["baseflow_depletion"][i] = dep
    cc["depletion_deficit"][i] = dd_owed[xid]
    cc["depletion_store"][i] = sd
    return dep


def read_allocations(model: dict, by_id: dict) -> list[dict]:
    out = []
    for a in sorted(model.get("allocations") or [], key=lambda a: a["id"]):
        x = by_id.get(a.get("nodeId"))
        if x is None or x["kind"] not in ("farm", "user"):
            continue
        # §2.12a: a storage-only (s21b) row is not a take; it neither caps nor scales a unit.
        if a.get("waterUse") == "21b":
            continue
        v = a.get("volumeM3PerYear")
        if not isinstance(v, (int, float)) or not v >= 0 or a.get("waterSource") not in ("surface", "groundwater"):
            continue
        lo = iso_to_ord(a["validFrom"]) if a.get("validFrom") else -(10**9)
        hi = iso_to_ord(a["validTo"]) if a.get("validTo") else 10**9
        if lo > hi:
            continue
        rate = a.get("maxRateM3s")
        out.append({"id": a["id"], "nodeId": a["nodeId"], "waterSource": a["waterSource"], "volume": float(v),
                    "from": lo, "to": hi, "months": list(a.get("months") or []), "rate": rate})
    return out


def licence_limit(lst: list[dict], o: int) -> float:
    """§2.12a: Σ rate × 86 400 over the source's allocations in force on the
    day whose months include it; none in force = no limit."""
    inforce = [a for a in lst if a["from"] <= o <= a["to"]]
    if not inforce:
        return math.inf
    m = cal_month(o)
    lim = 0.0
    for a in inforce:
        if a["months"] and m not in a["months"]:
            continue
        if a["rate"] is None:
            return math.inf
        lim += a["rate"] * 86400
    return lim


def note_limit(lb, nid, wy, room, src, use, r_, dem, short, o, ald):
    """§2.12a Which limit bound: the day's kind, when it counts."""
    if not r_:
        return
    rm, left, limit, budget = r_
    # One tolerance for the volumes: 1e-9 of the year's budget, of 1 m³ at least.
    eps = 1e-9 * max(budget, 1.0)
    if not (use >= rm - eps and short > 1e-9 * max(dem, 1.0)):
        return
    if left <= limit + eps:
        kind = "volumeDays"
    else:
        lst = ald[nid][src]
        inforce = [a for a in lst if a["from"] <= o <= a["to"]]
        outside = bool(inforce) and all(a["months"] and cal_month(o) not in a["months"] for a in inforce)
        kind = "monthsDays" if outside else "rateDays"
    row = lb.setdefault((nid, src, wy), {"days": 0, "volumeDays": 0, "rateDays": 0, "monthsDays": 0})
    row["days"] += 1
    row[kind] += 1


def network_order(nodes: list[dict], transfers: list[dict], extra: list[tuple[str, str]] = ()) -> list[dict]:
    """Upstream first, and a river off-take's destination after its source
    (§2.6a), and a remote share's receiving unit after the unit whose dam
    supplies it (§2.7k, `extra`): a topological order, ties by id."""
    by_id = {x["id"]: x for x in nodes}
    succ: dict[str, set[str]] = {x["id"]: set() for x in nodes}
    for x in nodes:
        if x.get("downstreamNodeId") is not None:
            succ[x["id"]].add(x["downstreamNodeId"])
    for t in transfers:
        if t.get("source") == "river" and t.get("enabled", True) and t["fromNodeId"] in by_id and t["toNodeId"] in by_id:
            succ[t["fromNodeId"]].add(t["toNodeId"])
    for a, b in extra:
        succ[a].add(b)
    indeg = {k: 0 for k in succ}
    for k, vs in succ.items():
        for v in vs:
            indeg[v] += 1
    ready = sorted(k for k, d in indeg.items() if d == 0)
    order = []
    while ready:
        k = ready.pop(0)
        order.append(by_id[k])
        for v in sorted(succ[k]):
            indeg[v] -= 1
            if indeg[v] == 0:
                ready.append(v)
                ready.sort()
    if len(order) != len(nodes):
        raise Refused("an off-take loop (the generator never makes one)")
    return order
