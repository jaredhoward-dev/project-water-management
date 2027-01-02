"""Hand-built inputs that pin the points the documentation left open until
this cross-check (verify/README.md § Findings). Each one was worked out by
hand for the documented reading and for the plausible other readings, and
the engine's output picked the documented one; diff.py runs them on every
`pnpm test:verify`, and test_verify.py's mutants show each one sees the
difference. All data is invented.
"""

from __future__ import annotations

import datetime as dt


def _node(i: str, kind: str, down: str | None, **kw) -> dict:
    n = {
        "id": i, "name": i, "kind": kind, "downstreamNodeId": down, "sortOrder": 0, "areaKm2": 0,
        "pctUpstreamToDam": 0, "pctRunoffToDam": 0, "damCapacityM3": 0,
        "damInitialPct": 0, "damMinPct": 0, "divertCapacityM3Day": 0, "irrigationEfficiency": 1,
        "returnFlowFraction": 0, "damAreaFullM2": 1, "damAreaExponent": 0.7, "damSeepagePerDay": 0,
    }
    n.update(kw)
    return n


def _settings(**kw) -> dict:
    s = {
        "runoffModel": "gr4j",
        "apanMm": [100] * 12,
        "panCoefficient": [0.7] * 12,
        "gr4j": {"x1": 350, "x2": 0, "x3": 90, "x4": 1.7, "warmupDays": 0},
        "lakeEvapFactor": 0,
        "ewrPragmaticM3PerDay": [0] * 12,
        "effectiveRainStoreMm": 0,
    }
    s.update(kw)
    return s


def _rule(i, a, b, rate_m3_day, reserve, priority=0) -> dict:
    return {
        "id": i, "fromNodeId": a, "toNodeId": b, "months": list(range(1, 13)), "maxRateM3s": rate_m3_day / 86400,
        "dailyCapM3": None, "minStoragePct": reserve, "enabled": True, "priority": priority,
    }


def _dry(days: int, start="2020-01-01") -> dict:
    return {"rain_catchment_mm": {"startDate": start, "values": [0.0] * days}}


def band_and_room() -> dict:
    """One priority, one source dam (1 000 m³, full): rule a keeps 50 % and
    may send 400 m³/day into a receiver with 100 m³ of room; rule b keeps 0 %
    and may send 800 m³/day into an empty dam. The receiver's room is shared
    first (a wants 100), then the source's bands: 1 000–500 m³ is shared
    100 : 800 (a 55.6, b 444.4), 500–0 m³ goes to b (355.6 more), so a moves
    55.6 and b 800. Bands first and the room after would give a 100."""
    nodes = [
        _node("o", "gauge", None),
        _node("s", "farm", "o", areaKm2=1, damCapacityM3=1000, damInitialPct=1),
        _node("x", "farm", "o", areaKm2=1, damCapacityM3=1000, damInitialPct=0.9),
        _node("y", "farm", "o", areaKm2=1, damCapacityM3=100000, damInitialPct=0),
    ]
    rules = [_rule("ra", "s", "x", 400, 0.5), _rule("rb", "s", "y", 800, 0.0)]
    return {"settings": _settings(), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": rules}, "series": _dry(5)}


def room_while_sending() -> dict:
    """A full receiver that also sends at a lower priority the same day: its
    room is counted from yesterday's storage (§2.6: cap − storage[t−1] …), so
    what it sends first does not make room for what it receives."""
    nodes = [
        _node("o", "gauge", None),
        _node("s", "farm", "o", areaKm2=1, damCapacityM3=1000, damInitialPct=1),
        _node("x", "farm", "o", areaKm2=1, damCapacityM3=1000, damInitialPct=1),
        _node("y", "farm", "o", areaKm2=1, damCapacityM3=100000, damInitialPct=0),
    ]
    rules = [_rule("r1", "x", "y", 300, 0.0, priority=0), _rule("r2", "s", "x", 300, 0.0, priority=1)]
    return {"settings": _settings(), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": rules}, "series": _dry(5)}


def accumulation_window_run() -> dict:
    """A 60 mm reading after 150 blank days (an outage). Bias-corrected
    CHIRPS has 100 mm early in the outage but only 10 mm in its last 92
    days, and none on the reading day or either side of it. The run test
    reads the outage's last 92 days, so the reading is not set aside and the
    60 mm stays on its day; reading the whole outage would set it aside.
    (Up to engine 1.83.0 this probe was 150 zeros and a window's run; since
    1.84.0 zeros are no run and a window's run is at most 7 blank days, so
    the 92-day limit bounds only an outage.)"""
    days = 200
    reading = 170
    catch = [None] * days
    for j in range(reading - 150):
        catch[j] = 0.0
    catch[reading] = 60.0
    for j in range(reading + 1, days):
        catch[j] = 1.0
    ch = [0.0] * days
    for j in range(reading - 150, reading - 130):
        ch[j] = 5.0  # 100 mm, outside the last 92 days
    for j in range(reading - 60, reading - 50):
        ch[j] = 1.0  # 10 mm inside them
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=5)]
    series = {
        "rain_catchment_mm": {"startDate": "2020-01-01", "values": catch},
        "rain_chirps_mm": {"startDate": "2020-01-01", "values": ch},
    }
    return {"settings": _settings(), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}


def low_vs_chirps_median() -> dict:
    """Eight judged water years with catchment/CHIRPS ratios 0.52, 0.57, 0.9,
    1.0, 1.2, 1.3, 1.4 and 1.5. The usual ratio is their median, the mean of
    the middle two (1.1), so only 0.52 is below half of it and left out of the
    CHIRPS fit (the lower middle would leave out neither, the upper both).
    Each year has a blank fortnight, so the factors show in the filled rain."""
    ratios = [0.52, 0.57, 0.9, 1.0, 1.2, 1.3, 1.4, 1.5]
    start = dt.date(2010, 10, 1)
    end = dt.date(2010 + len(ratios), 9, 30)
    days = (end - start).days + 1
    catch: list = []
    ch: list = []
    for k in range(days):
        d = start + dt.timedelta(days=k)
        wy = d.year if d.month >= 10 else d.year - 1
        r = ratios[wy - 2010]
        c = 2.0 + (k % 5)
        catch.append(None if (d.month == 3 and d.day <= 14) else c)
        ch.append(c / r)
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=5)]
    series = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": catch},
        "rain_chirps_mm": {"startDate": start.isoformat(), "values": ch},
    }
    return {"settings": _settings(), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}


def chirps_fit_ranges(kind: str = "nearest") -> dict:
    """Listed CHIRPS fit ranges (model.md §2.4b *Fit period*). Thirteen water
    years from 1 October 2008, the catchment / CHIRPS ratio stepping up 0.05
    a year from 0.8 (and a little by month), so each range's factors differ
    and a gap filled from the wrong range shows. Every year has blank days
    early in January (a month with its own factor in a four-year range) and
    a blank fortnight in March (short of 90 shared days there, so the
    range's pooled factor).

    - `nearest`: ranges 2016–2019 and 2009–2012, listed later first. 2008
      takes the first range; 2013 the earlier (one year off against three),
      2015 the later, and 2014, two years from each, the later; 2020 the
      later.
    - `record`: the record runs on to 15 November 2021 and a third range
      holds 2021 alone: 46 shared days, too few for its own or its pooled
      factor, so each month takes its factor over the three ranges together.
      2020, a year from 2019 and from 2021, takes the 2021 range's.
    - `record-pooled`: ranges 2009 and 2021 alone. All the ranges together
      have under 90 shared days in every month, so the 2021 range's months
      take the pooled factor over the ranges together.
    - `short`: the 2021 range alone: no factor anywhere, so CHIRPS is raw.
    - `off-record`: one range of years the record doesn't reach (1990–1991):
      no factor, and every gap takes that range's nothing (raw CHIRPS).
    - `empty`, `backwards`, `no-reason`, `blank-reason`, `fractional`: lists
      with no usable range (none; 2012 to 2009; a reason of "" or of spaces;
      a year of 2009.5): the whole record is fitted, as `'all'`.
    - `overlap`, `overlap-later-first`: 2009–2012 and 2012–2015 share 2012;
      the one listed second is ignored, so the other's factors fill every
      year.
    - `mixed`: a backwards range, 2016–2019 and a range without a reason:
      2016–2019 alone is used.
    - `year-low`, `year-high`, `long-reason`, `reason-not-text`,
      `unknown-field`, `not-an-object`, `unknown-mode`: more lists with no
      usable range, each by one of the API's limits (api.md: years
      1800–2200, a reason of 1–500 characters, no other field): 1700–1750;
      2009–2201; a reason of 501 characters; a reason that is the number 7;
      a range with a `note` beside its three fields; an entry that is a
      number; the setting a word that isn't `all`. The whole record is
      fitted.
    - `reason-500`: 2009–2012 with a reason of exactly 500 characters (and
      spaces round it), which is usable.
    - `over-100`: 100 backwards ranges, then 2009–2012: only the first 100
      entries are read, so none is usable and the whole record is fitted."""
    start = dt.date(2008, 10, 1)
    end = dt.date(2021, 11, 15) if kind in ("record", "record-pooled", "short") else dt.date(2021, 9, 30)
    days = (end - start).days + 1
    catch: list = []
    ch: list = []
    for k in range(days):
        d = start + dt.timedelta(days=k)
        wy = d.year if d.month >= 10 else d.year - 1
        r = (0.8 + 0.05 * (wy - 2008)) * (1 + 0.05 * (d.month % 4))
        c = 2.0 + (k % 5)
        blank = (d.month == 1 and d.day <= 3) or (d.month == 3 and d.day <= 14) or (d.month == 11 and d.day in (5, 6))
        catch.append(None if blank else c)
        ch.append(round(c / r, 3))

    def rg(a, b, reason="invented network change"):
        return {"fromWaterYear": a, "toWaterYear": b, "reason": reason}

    ranges = {
        "nearest": [rg(2016, 2019), rg(2009, 2012)],
        "record": [rg(2016, 2019), rg(2021, 2021), rg(2009, 2012)],
        "record-pooled": [rg(2009, 2009), rg(2021, 2021)],
        "short": [rg(2021, 2021)],
        "off-record": [rg(1990, 1991)],
        "empty": [],
        "overlap": [rg(2009, 2012), rg(2012, 2015)],
        "overlap-later-first": [rg(2012, 2015), rg(2009, 2012)],
        "backwards": [rg(2012, 2009)],
        "no-reason": [rg(2009, 2012, "")],
        "blank-reason": [rg(2009, 2012, "  ")],
        "fractional": [rg(2009.5, 2012)],
        "mixed": [rg(2012, 2009), rg(2016, 2019), rg(2009, 2012, "")],
        "year-low": [rg(1700, 1750)],
        "year-high": [rg(2009, 2201)],
        "long-reason": [rg(2009, 2012, "x" * 501)],
        "reason-500": [rg(2009, 2012, "  " + "x" * 500 + "  ")],
        "reason-not-text": [rg(2009, 2012, 7)],
        "unknown-field": [{**rg(2009, 2012), "note": "invented"}],
        "not-an-object": [7],
        "unknown-mode": "ranges",
        "over-100": [rg(2012, 2009)] * 100 + [rg(2009, 2012)],
    }[kind]
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=5)]
    series = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": catch},
        "rain_chirps_mm": {"startDate": start.isoformat(), "values": ch},
    }
    return {
        "settings": _settings(chirpsFitPeriod=ranges),
        "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []},
        "series": series,
    }


def chirps_fit_ranges_accumulation() -> dict:
    """The accumulation check (§2.4d) reads CHIRPS × the day's own range's
    factors. Water years 2010–2011 read 0.6 × CHIRPS and 2012–2013 3 ×, one
    range each (two years, so every month takes its range's pooled factor);
    over the whole record the ratio is about 1.8. On 10 February 2013 a
    50 mm reading follows five blank days on which CHIRPS read 2.5 mm a day
    (0 on the day before, the day and the day after). Over the run's first
    four days that is 10 mm of CHIRPS: 30 mm at the range's 3 ×, which is
    half the reading or more, so it is an accumulation and is spread;
    18 mm at the whole record's 1.8 ×, which is not, and the 50 mm would
    stay on its day."""
    start = dt.date(2010, 10, 1)
    end = dt.date(2014, 9, 30)
    reading = dt.date(2013, 2, 10)
    catch: list = []
    ch: list = []
    for k in range((end - start).days + 1):
        d = start + dt.timedelta(days=k)
        wy = d.year if d.month >= 10 else d.year - 1
        h = 2.0 + (k % 5)
        back = (reading - d).days
        if back == 0:
            catch.append(50.0)
            ch.append(0.0)
        elif 1 <= back <= 5:
            catch.append(None)
            ch.append(0.0 if back == 1 else 2.5)
        elif back == -1:
            catch.append(0.6 * h if wy <= 2011 else 3 * h)
            ch.append(0.0)
        else:
            catch.append(0.6 * h if wy <= 2011 else 3 * h)
            ch.append(h)
    ranges = [
        {"fromWaterYear": 2010, "toWaterYear": 2011, "reason": "invented: the old network"},
        {"fromWaterYear": 2012, "toWaterYear": 2013, "reason": "invented: two ridge gauges added"},
    ]
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=5)]
    series = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": catch},
        "rain_chirps_mm": {"startDate": start.isoformat(), "values": ch},
    }
    return {
        "settings": _settings(chirpsFitPeriod=ranges),
        "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []},
        "series": series,
    }


def rain_source_periods(variant: str = "") -> dict:
    """Rain-source periods (§2.4e), fixed factors. October 2012 to September
    2016: CHIRPS 2–6 mm a day, the catchment gauge 2 × it (2.5 × in October
    and November 2013). The alternative gauge runs from December 2013 to
    15 November 2016, 3–6 mm a day.

    Period A, December 2013 to December 2014, twelve different factors: the
    gauge's readings there (0.01 × CHIRPS, then zeros from June 2014 to
    February 2015) are never used. Its points: each day takes its calendar
    month's factor from the Oct … Sep list; five blank days of the
    alternative gauge in March take CHIRPS × the §2.4b factor, and so does
    its negative value on 20 March (settled from runModel: a value below 0
    is no reading of the alternative series); the replaced days are in no §2.4b fit, and water year 2013 is not
    a low-vs-CHIRPS year once they are left out, so its October and November
    (at 2.5 ×) stay in the fit, which the gaps of October and November 2015
    show; and the zero run goes on for 59 days after the period (January and
    February 2015), which the checks, reading the record as stored, still
    flag: filled from CHIRPS above the 2 mm threshold, kept dry at it.

    Period B, August to November 2016, runs past the gauge, the CHIRPS (both
    end on 30 September) and the forecast (October): the run goes on to the
    alternative gauge's last day, 15 November; its blank days in October
    take the forecast.

    Units f1 and f2 run on the catchment's rain. Unit f3 has a gauge of its
    own, which the catchment's periods don't touch (§2.4h rule 1).

    `variant` 'ends-before': period B ends on 30 September and the
    alternative gauge on 20 September, so the window is the record's."""
    start = dt.date(2012, 10, 1)
    end = dt.date(2016, 9, 30)
    alt0 = dt.date(2013, 12, 1)
    alt1 = dt.date(2016, 9, 20) if variant == "ends-before" else dt.date(2016, 11, 15)
    catch: list = []
    ch: list = []
    for k in range((end - start).days + 1):
        d = start + dt.timedelta(days=k)
        h = 2.0 + (k % 5)
        ch.append(h)
        if dt.date(2014, 6, 1) <= d <= dt.date(2015, 2, 28):
            catch.append(0.0)
        elif dt.date(2013, 12, 1) <= d <= dt.date(2014, 5, 31):
            catch.append(0.01 * h)
        elif (d.year, d.month) in ((2013, 10), (2013, 11)):
            catch.append(2.5 * h)
        elif (d.year, d.month) in ((2015, 10), (2015, 11)) and 5 <= d.day <= 9:
            catch.append(None)
        else:
            catch.append(2 * h)
    alt: list = []
    for k in range((alt1 - alt0).days + 1):
        d = alt0 + dt.timedelta(days=k)
        if dt.date(2014, 3, 10) <= d <= dt.date(2014, 3, 14) or dt.date(2016, 10, 10) <= d <= dt.date(2016, 10, 12):
            alt.append(None)
        elif d == dt.date(2014, 3, 20):
            alt.append(-1.0)
        else:
            alt.append(3.0 + (k % 4))
    prov = {"source": "invented", "fittedFrom": "2010-10-01", "fittedTo": "2012-09-30", "method": "invented"}
    periods = [
        {"start": "2016-08-01", "end": "2016-09-30" if variant == "ends-before" else "2016-11-30", "series": "rain_catchment_alt_mm",
         "factors": [1.5] * 12, "provenance": prov, "reason": "invented: the gauge closed"},
        {"start": "2013-12-01", "end": "2014-12-31", "series": "rain_catchment_alt_mm",
         "factors": [0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.1, 1.2, 1.3, 1.4, 1.6, 1.8], "provenance": prov, "reason": "invented: the gauge moved"},
    ]
    nodes = [
        _node("o", "gauge", None),
        _node("f1", "farm", "o", areaKm2=5),
        _node("f2", "farm", "o", areaKm2=3, mapMm=900),
        _node("f3", "farm", "o", areaKm2=2),
    ]
    series = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": catch},
        "rain_chirps_mm": {"startDate": start.isoformat(), "values": ch},
        "rain_catchment_alt_mm": {"startDate": alt0.isoformat(), "values": alt},
        "rain_forecast_mm": {"startDate": "2016-10-01", "values": [1.5] * 31},
        # f3's own gauge (§2.4h rule 1): the catchment's periods name days of the catchment gauge, not of this one.
        "rain_catchment_mm@f3": {"startDate": start.isoformat(), "values": [4.0 + (k % 3) for k in range(len(catch))]},
    }
    return {
        "settings": _settings(rainSource=periods, unitRain={"mode": "perUnit"}),
        "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []},
        "series": series,
    }


def _rain_source_units_base(alt_blank: tuple[dt.date, dt.date]) -> tuple[dt.date, int, dict, list]:
    """The records the two per-unit rain-source probes share (all invented):
    October 2011 to September 2016, a catchment gauge with a wet day every
    third day, a catchment CHIRPS that is no multiple of it, and an
    alternative gauge over the one period, December 2013 to December 2014,
    blank over `alt_blank` (inclusive). The CHIRPS bias correction is off in
    both probes, so a period day the alternative gauge lacks reads the raw
    catchment CHIRPS, a level no gauge day is at."""
    start = dt.date(2011, 10, 1)
    n = (dt.date(2016, 9, 30) - start).days + 1
    gauge = _wave(start, n, 0)
    chirps = [round(1.0 + (i % 4) * 0.5, 1) for i in range(n)]
    a0 = dt.date(2013, 12, 1)
    alt: list = []
    for i in range((dt.date(2014, 12, 31) - a0).days + 1):
        d = a0 + dt.timedelta(days=i)
        alt.append(None if alt_blank[0] <= d <= alt_blank[1] else float(5 + (i % 6)) if i % 2 == 0 else 0.0)
    series = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": gauge},
        "rain_chirps_mm": {"startDate": start.isoformat(), "values": chirps},
        "rain_catchment_alt_mm": {"startDate": a0.isoformat(), "values": alt},
    }
    prov = {"source": "invented", "fittedFrom": "2011-10-01", "fittedTo": "2013-09-30", "method": "invented"}
    periods = [{
        "start": "2013-12-01", "end": "2014-12-31", "series": "rain_catchment_alt_mm",
        "factors": [1.5, 1.4, 1.3, 1.2, 1.1, 1.0, 0.9, 0.8, 0.7, 0.6, 2.0, 1.8], "provenance": prov, "reason": "invented: the gauge moved",
    }]
    return start, n, series, periods


def rain_source_gauge_map() -> dict:
    """A rain-source period beside a gauge MAP (§2.4e with §2.4h rule 2):
    rule 2's gauge rain is the prepared catchment rain on the days it has a
    value, after the rain-source periods and before the CHIRPS infill. So on
    a period day the alternative gauge reads, a rule 2 unit takes that
    reading × the period's factor × its MAP ratio; on a period day it lacks
    (March 2014 here), the catchment has only its CHIRPS fallback, which is
    no gauge rain, and the unit goes on to the next link of its chain.

    Gauge MAP 600 mm. Unit a (MAP 900, ratio 1.5) has no CHIRPS of its own:
    in March 2014 it takes the catchment's rain (the raw CHIRPS) × 1.5, which
    on its own can't tell the period's series from its fallback. Unit b (MAP
    1200, ratio 2) has its own CHIRPS, 9–11 mm a day against the catchment's
    1–2.5: in March 2014 it runs on that, levelled, and on every other period
    day on the alternative gauge × factor × 2, never on its own CHIRPS. Unit
    c has no MAP and its own CHIRPS (rule 3): the period doesn't reach it.
    Unit d (MAP 300, ratio 0.5) has a gauge of its own with a blank fortnight
    in June 2014 and its own CHIRPS blank over the second week of it: rule
    1's third link reads the alternative gauge × factor × 0.5 there."""
    start, n, series, periods = _rain_source_units_base((dt.date(2014, 3, 1), dt.date(2014, 3, 31)))
    series["rain_chirps_mm@b"] = {"startDate": start.isoformat(), "values": [9.0 + (i % 3) for i in range(n)]}
    series["rain_chirps_mm@c"] = {"startDate": start.isoformat(), "values": [0.5 + (i % 5) for i in range(n)]}
    own: list = [float(2 + (i % 7)) if i % 2 else 0.0 for i in range(n)]
    own_c: list = [3.0 + (i % 2) for i in range(n)]
    for i in range(n):
        d = start + dt.timedelta(days=i)
        if dt.date(2014, 6, 1) <= d <= dt.date(2014, 6, 14):
            own[i] = None
        if dt.date(2014, 6, 8) <= d <= dt.date(2014, 6, 14):
            own_c[i] = None
    series["rain_catchment_mm@d"] = {"startDate": start.isoformat(), "values": own}
    series["rain_chirps_mm@d"] = {"startDate": start.isoformat(), "values": own_c}
    src = {"mapSource": "invented"}
    nodes = [
        _node("o", "gauge", None),
        _node("a", "farm", "o", areaKm2=4, mapMm=900, **src),
        _node("b", "farm", "o", areaKm2=3, mapMm=1200, **src),
        _node("c", "farm", "o", areaKm2=2),
        _node("d", "farm", "o", areaKm2=1, mapMm=300, **src),
    ]
    ur = {"mode": "perUnit", "gaugeMapMm": 600, "gaugeMapSource": "invented", "mapPeriod": {"start": "2012-01-01", "end": "2015-12-31"}}
    return _net(nodes, series, rainSource=periods, unitRain=ur, chirpsBiasCorrection="none")


def rain_source_reference() -> dict:
    """A rain-source period beside a reference gauge (§2.4e with §2.4h
    *Reference gauge*): the fit reads the checked catchment rain over its
    whole record, including the days a period sets from its series, so on
    those days it compares the alternative gauge × its factor, not the
    gauge, with the cell; a period day the alternative gauge lacks holds
    only the CHIRPS fallback, which is before no infill and so no reading.

    The cell at unit r is the catchment gauge × 0.5 on the gauge's wet days
    and 1 mm on its dry ones, in every month, so each factor without the
    period would be near 2; the gauge's own readings inside the period,
    which nothing uses, are those of every other year. The alternative gauge is far wetter (5–10
    mm every other day, × 0.6 to 2.0), so each month's factor moves with the
    period's thirteen months in the sums. It is blank from 1 February to
    31 March 2014, where the catchment has only its raw CHIRPS (the bias
    correction is off), which is no reading: February and March are fitted
    on the other four years' days alone. Units r, a (MAP 800) and b (no
    MAP) each run on their own CHIRPS × f × k_unit."""
    start, n, series, periods = _rain_source_units_base((dt.date(2014, 2, 1), dt.date(2014, 3, 31)))
    gauge = series["rain_catchment_mm"]["values"]
    series["rain_chirps_cell_mm@r"] = {"startDate": start.isoformat(), "values": [round(g * 0.5, 2) if g > 0 else 1.0 for g in gauge]}
    for k, uid in enumerate(["r", "a", "b"]):
        series[f"rain_chirps_mm@{uid}"] = {"startDate": start.isoformat(), "values": _wave(start, n, k + 1, 0.6 + 0.1 * k)}
    src = {"mapSource": "invented"}
    nodes = [
        _node("o", "gauge", None),
        _node("r", "farm", "o", areaKm2=2, mapMm=500, **src),
        _node("a", "farm", "o", areaKm2=3, mapMm=800, **src),
        _node("b", "farm", "o", areaKm2=1),
    ]
    ur = {"mode": "perUnit", "reference": {"gauge": "rain_catchment_mm", "unitId": "r"}, "mapPeriod": {"start": "2012-01-01", "end": "2015-12-31"}}
    return _net(nodes, series, rainSource=periods, unitRain=ur, chirpsBiasCorrection="none")


def rain_source_fit(variant: str = "") -> dict:
    """A rain-source period with fitted factors (§2.4e 'fit'): factor(m) =
    (Σ catchment ÷ Σ reference, month m, the reference era) ÷ (Σ alternative
    ÷ Σ reference, month m, over the period), each ratio with the §2.4b
    minimum sample (90 shared days and 50 mm, else the pooled ratio), the
    result clamped to 0.25–4. All invented.

    October 2004 to September 2016. CHIRPS, the reference, 2–6 mm a day; the
    catchment gauge CHIRPS × (1.5 + 0.1 × the calendar month), × 1.25 more
    from October 2010. The reference era is water years 2005–2009 (October
    2005 to September 2010), so the wetter last years, and water year 2004,
    are outside it. The catchment side's trusted days: water year 2008 runs
    at a fifth of its level, a low-vs-CHIRPS year, left out; January to June
    2008 is a second period, on fixed factors, where the gauge reads 10 ×
    CHIRPS, left out; that leaves February 84 shared days (pooled) and April
    and June exactly 90 (their own ratio); August is blank in 2007 and 2010,
    which with the low year's leaves 2006's and 2008's: 62 days, pooled.

    The fitted period is October 2012 to September 2016, where the gauge
    reads 10 × CHIRPS, never used. The alternative gauge is CHIRPS × (0.8 +
    0.05 × month), × 0.2 in November (a factor past 4, clamped), blank in
    June 2013, 2014 and 2015: June's 30 shared days take the pooled ratio,
    and those blank days the CHIRPS × the §2.4b factor. In the 2008 period
    the alternative gauge reads 3 × CHIRPS, which the fit of the later
    period must not read.

    `variant` 'reanalysis': the reference is `rain_reanalysis_mm`, a series
    that is no multiple of the CHIRPS. 'thin': the fitted period starts on
    10 July 2016, 83 days, so neither the months nor the pool reach the
    minimum sample: no month has a factor and every day of the period falls
    through to the CHIRPS fallback (the gauge's 10 × CHIRPS there is still
    never used)."""
    start = dt.date(2004, 10, 1)
    end = dt.date(2016, 9, 30)
    n = (end - start).days + 1
    p0 = dt.date(2016, 7, 10) if variant == "thin" else dt.date(2012, 10, 1)
    ch: list = []
    catch: list = []
    re: list = []
    for k in range(n):
        d = start + dt.timedelta(days=k)
        h = 2.0 + (k % 5)
        ch.append(h)
        re.append(3.0 + (k % 3) + (1.0 if d.month in (12, 1, 2) else 0.0))
        v = h * (1.5 + 0.1 * d.month) * (1.25 if d >= dt.date(2010, 10, 1) else 1.0)
        if dt.date(2008, 10, 1) <= d <= dt.date(2009, 9, 30):
            v *= 0.2
        if dt.date(2008, 1, 1) <= d <= dt.date(2008, 6, 30) or d >= dt.date(2012, 10, 1):
            v = 10 * h
        if d.month == 8 and d.year in (2007, 2010):
            v = None
        catch.append(None if v is None else round(v, 3))
    a0 = dt.date(2008, 1, 1)
    alt: list = []
    for k in range((end - a0).days + 1):
        d = a0 + dt.timedelta(days=k)
        h = ch[(d - start).days]
        if d <= dt.date(2008, 6, 30):
            alt.append(3 * h)
        elif d < dt.date(2012, 10, 1) or (d.month == 6 and d.year in (2013, 2014, 2015)):
            alt.append(None)
        else:
            alt.append(round(h * (0.2 if d.month == 11 else 0.8 + 0.05 * d.month), 3))
    prov = {"source": "invented", "fittedFrom": "2005-10-01", "fittedTo": "2007-09-30", "method": "invented"}
    ref = "rain_reanalysis_mm" if variant == "reanalysis" else "rain_chirps_mm"
    periods = [
        {"start": "2008-01-01", "end": "2008-06-30", "series": "rain_catchment_alt_mm", "factors": [1.2] * 12, "provenance": prov, "reason": "invented: the gauge was moved for a season"},
        {"start": p0.isoformat(), "end": "2016-09-30", "series": "rain_catchment_alt_mm", "factors": "fit",
         "fitReference": {"series": ref, "fromWaterYear": 2005, "toWaterYear": 2009}, "reason": "invented: the gauge closed"},
    ]
    series = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": catch},
        "rain_chirps_mm": {"startDate": start.isoformat(), "values": ch},
        "rain_catchment_alt_mm": {"startDate": a0.isoformat(), "values": alt},
    }
    if variant == "reanalysis":
        series["rain_reanalysis_mm"] = {"startDate": start.isoformat(), "values": re}
    nodes = [_node("o", "gauge", None), _node("f1", "farm", "o", areaKm2=5), _node("f2", "farm", "o", areaKm2=3)]
    return _net(nodes, series, rainSource=periods, unitRain={"mode": "perUnit"})


def rain_source_window(variant: str) -> dict:
    """Where a run ends under a rain-source period (§2.1, §2.4e): on the
    last day with rain the model can use. October 2014 on: CHIRPS 2–6 mm a
    day to 30 June 2015, the gauge 2 × it, the alternative gauge 3–6 mm a
    day from 1 March to 10 August 2015, no forecast, no simulation end.

    'alt-past-period': the period is April to July 2015 and the gauge ends
    on 20 July, inside it. The run ends on 31 July, the alternative gauge's
    last day inside the period: its days after the period (to 10 August)
    are rain nothing reads.

    'gauge-past-alt' (dense seed 144's shape): the period runs to December
    2015 and the gauge to 30 September, inside it, past the alternative
    gauge, whose last value, on 10 August, is −1 mm. The gauge's readings
    inside the period are never used, so they don't hold the window, and
    the negative value is no reading: the run ends on 9 August."""
    start = dt.date(2014, 10, 1)
    gauge_end = dt.date(2015, 7, 20) if variant == "alt-past-period" else dt.date(2015, 9, 30)
    chirps_end = dt.date(2015, 6, 30)
    alt0, alt1 = dt.date(2015, 3, 1), dt.date(2015, 8, 10)
    ch = [2.0 + (k % 5) for k in range((chirps_end - start).days + 1)]
    catch = [2 * (2.0 + (k % 5)) for k in range((gauge_end - start).days + 1)]
    alt: list = [3.0 + (k % 4) for k in range((alt1 - alt0).days + 1)]
    if variant == "gauge-past-alt":
        alt[-1] = -1.0
    period = {
        "start": "2015-04-01", "end": "2015-07-31" if variant == "alt-past-period" else "2015-12-31",
        "series": "rain_catchment_alt_mm", "factors": [1.2] * 12,
        "provenance": {"source": "invented", "fittedFrom": "2010-10-01", "fittedTo": "2012-09-30", "method": "invented"},
        "reason": "invented: the gauge moved",
    }
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=5)]
    return {
        "settings": _settings(rainSource=[period]),
        "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []},
        "series": {
            "rain_catchment_mm": {"startDate": start.isoformat(), "values": catch},
            "rain_chirps_mm": {"startDate": start.isoformat(), "values": ch},
            "rain_catchment_alt_mm": {"startDate": alt0.isoformat(), "values": alt},
        },
    }


def negative_reading() -> dict:
    """A negative catchment reading is still a reading: it blocks the CHIRPS
    fallback, shows as recorded in rain_final and runs as 0 mm (GR4J, demand
    and rain on the dam)."""
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=5, damCapacityM3=20000, damInitialPct=0.5, damAreaFullM2=8000)]
    series = {
        "rain_catchment_mm": {"startDate": "2020-01-01", "values": [1.0, -3.0, None, 4.0, 0.0]},
        "rain_chirps_mm": {"startDate": "2020-01-01", "values": [9.0, 10.0, 11.0, 12.0, 13.0]},
    }
    return {"settings": _settings(), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}


def zero_catchment_area() -> dict:
    """Farms without area and no catchmentAreaKm2: GR4J has no area to turn
    millimetres into m³, so the run is refused."""
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=0)]
    return {"settings": _settings(), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": _dry(5)}


def binding_site_tie() -> dict:
    """One farm upstream of a gauge that is an EWR site and of the outlet,
    with the same EWR at both (its share is 1) and the same flow: equal
    charges, so the binding site is the most downstream one, the outlet
    (index 0 in ewr_binding_site)."""
    nodes = [
        _node("o", "gauge", None),
        _node("g", "gauge", "o"),
        _node("f", "farm", "g", areaKm2=5, damCapacityM3=50000, damInitialPct=1, pctRunoffToDam=1),
    ]
    crops = [{"id": "c", "name": "c", "cropFactor": [1.0] * 12}]
    areas = [{"nodeId": "f", "cropId": "c", "areaM2": 500000}]
    rain = [0.0, 30.0, 5.0] + [0.0] * 27
    s = _settings(ewrPragmaticM3PerDay=[20000] * 12)
    return {"settings": s, "model": {"nodes": nodes, "crops": crops, "cropAreas": areas, "transfers": []},
            "series": {"rain_catchment_mm": {"startDate": "2020-01-01", "values": rain}}}


def forecast_tail_warmup() -> dict:
    """40 days of recorded rain, then 6 days of forecast rain, and a 365-day
    warm-up: the warm-up cycles the 40 historical days only, never the
    forecast tail (§2.4a, §2.4f)."""
    rain = [0.0, 12.0, 3.0, 0.0, 25.0, 0.0, 0.0, 8.0] * 5
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=5)]
    series = {
        "rain_catchment_mm": {"startDate": "2020-01-01", "values": rain},
        "rain_forecast_mm": {"startDate": "2020-02-10", "values": [40.0, 30.0, 20.0, 60.0, 10.0, 5.0]},
    }
    s = _settings(gr4j={"x1": 200, "x2": 0, "x3": 60, "x4": 1.5, "warmupDays": 365})
    return {"settings": s, "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}


def scaled_no_demand_tail_year() -> dict:
    """A full allocation on a farm with no demand at all, over two water
    years, the second ending in a six-day forecast tail. Neither year can be
    scaled; the summary's row for each lists the volume registered over the
    days it would have been scaled on: the ordinary year's run days, the
    historical days of the year the tail starts in (§2.12a; engine ≥ 1.57.0,
    before which that year listed k × its demand, 0)."""
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=5, damCapacityM3=0)]
    alloc = [{
        "id": "a", "nodeId": "f", "waterSource": "surface", "volumeM3PerYear": 36500, "storageM3": None,
        "validFrom": None, "validTo": None, "months": [], "maxRateM3s": None,
    }]
    start = dt.date(2019, 10, 1)
    hist = (dt.date(2021, 3, 31) - start).days + 1
    series = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": [float(k % 4) for k in range(hist)]},
        "rain_forecast_mm": {"startDate": "2021-04-01", "values": [3.0, 0.0, 5.0, 0.0, 1.0, 2.0]},
    }
    s = _settings(allocationMode="fullAllocation")
    return {"settings": s, "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": [], "allocations": alloc},
            "series": series}


def full_allocation_tail_new_year() -> dict:
    """A full allocation whose forecast tail starts on 26 September and runs
    into the next water year: the tail's September days keep the factor of
    the year it started in (over that year's historical days), while its
    October days are a part year of their own, scaled to the volume
    prorated over them (§2.12a, §2.4f)."""
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=5)]
    crops, areas = _crop("f", 200000)
    alloc = [{
        "id": "a", "nodeId": "f", "waterSource": "surface", "volumeM3PerYear": 36500, "storageM3": None,
        "validFrom": None, "validTo": None, "months": [], "maxRateM3s": None,
    }]
    start = dt.date(2019, 10, 1)
    hist = (dt.date(2020, 9, 25) - start).days + 1
    series = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": [float(k % 7 == 0) * 6 for k in range(hist)]},
        "rain_forecast_mm": {"startDate": "2020-09-26", "values": [0.0, 2.0, 0.0, 0.0, 4.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0]},
    }
    s = _settings(allocationMode="fullAllocation", apanMm=[150] * 12)
    return {"settings": s, "model": {"nodes": nodes, "crops": crops, "cropAreas": areas, "transfers": [], "allocations": alloc},
            "series": series}


# Coverage probes: rules the docs settle but random networks rarely reach in
# a way a one-line change would show; each has a mutant in test_verify.py.


def _steady(days: int, mm: float, start="2020-01-01") -> dict:
    return {"rain_catchment_mm": {"startDate": start, "values": [mm] * days}}


def _crop(node: str, m2: float) -> tuple[list, list]:
    return [{"id": "c", "name": "c", "cropFactor": [1.0] * 12}], [{"nodeId": node, "cropId": "c", "areaM2": m2}]


def trigger_hysteresis() -> dict:
    """A trigger farm (§2.7e) whose dam starts below its 40 % trigger and
    rises while the pump covers most of the demand: the river pump stays on
    until the dam holds 70 % (the stop level), not only while it is below
    the trigger."""
    nodes = [
        _node("o", "gauge", None),
        _node("f", "farm", "o", areaKm2=1, damCapacityM3=20000, damInitialPct=0.35, pctRunoffToDam=0.05,
              supplyRule="trigger", supplyTriggerPct=0.4, supplyStopPct=0.7, pumpCapacityM3Day=300),
    ]
    crops, areas = _crop("f", 120000)
    s = _settings(effectiveRainFraction=0)
    return {"settings": s, "model": {"nodes": nodes, "crops": crops, "cropAreas": areas, "transfers": []}, "series": _steady(90, 20.0)}


def junior_user() -> dict:
    """A junior water user (§2.7c) above a senior one on the same reach
    takes only what the river carries beyond the senior's requirement."""
    nodes = [
        _node("o", "gauge", None),
        _node("s", "user", "o", userDemandM3Day=[3000] * 12, userPriority="senior", userReturnPct=0),
        _node("j", "user", "s", userDemandM3Day=[3000] * 12, userPriority="junior", userReturnPct=0),
        _node("f", "farm", "j", areaKm2=2),
    ]
    return {"settings": _settings(), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": _steady(60, 8.0)}


def priority_user_fixed_restriction() -> dict:
    """A Priority user's fixed restriction % (§2.7c, engine 1.86.0, issue #523
    B3) with no drought restriction rule: it acts only in the curtailment table
    and under the rule (§2.7i), both outside this cross-check, so every daily
    series is the user's without it: it takes its whole demand, and the farm
    upstream passes its whole claim."""
    nodes = [
        _node("o", "gauge", None),
        _node("s", "user", "o", userDemandM3Day=[3000] * 12, userPriority="senior", userReturnPct=0, userRestrictionPct=0.4),
        _node("f", "farm", "s", areaKm2=2, damCapacityM3=50000, damInitialPct=0.5, pctUpstreamToDam=1, pctRunoffToDam=1),
    ]
    return {"settings": _settings(), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": _steady(60, 8.0)}


def offtake_keep_bands() -> dict:
    """Three river off-takes of one priority from one farm (§2.6a): two keep a
    hands-off flow of 2 000 m³/day, the third keeps nothing and may take
    1 m³/day. The flow between two successive keeps goes to the rules keeping
    that much or less, so the two never leave the river below 2 000 m³/day
    beside the third's 1 m³ (scaled to the flow above the lowest keep, they
    took down to 2 × 2 000 − the flow). The rain rises over the run, so the
    flow crosses the keep on some days and twice it on others."""
    nodes = [
        _node("o", "gauge", None),
        _node("s", "farm", "o", areaKm2=3),
        _node("d1", "farm", "o", areaKm2=0.1),
        _node("d2", "farm", "o", areaKm2=0.1),
        _node("d3", "farm", "o", areaKm2=0.1),
    ]

    def ot(i, b, m3_day, hands_off):
        return {
            "id": i, "fromNodeId": "s", "toNodeId": b, "months": list(range(1, 13)), "maxRateM3s": m3_day / 86400,
            "dailyCapM3": None, "minStoragePct": 0, "enabled": True, "priority": 0, "source": "river",
            "handsOffM3Day": hands_off, "handsOffEwr": False, "lossPct": 0, "sizing": "capacity", "topUpDam": False,
        }

    transfers = [ot("b1", "d1", 20000, 2000), ot("b2", "d2", 20000, 2000), ot("c", "d3", 1, None)]
    days = 150
    series = {"rain_catchment_mm": {"startDate": "2020-01-01", "values": [round(0.2 * k, 1) for k in range(days)]}}
    return {"settings": _settings(), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": transfers}, "series": series}


def diversion_curve_canal() -> dict:
    """River off-takes sized by a diversion curve (§2.6a, engine 1.113.0), a canal of the shape the client's
    hydrologist gave (2026-11-02) with invented numbers: 2000 · x^-0.9 percent of the river, at most 95 %, a canal
    of 0.25 m³/s, on three rivers: in L/s (a share falling from 95 % above 29.5 L/s, the canal never full), in
    m³/s (95 % of the river up to the canal's 0.25 m³/s), and in L/s reading the natural flow, below a farm that
    irrigates from the river, with a hands-off flow of 500 m³/day and 10 % conveyance losses. The rain rises over
    the run, so each river runs from its low flows through the knee to past the canal. The canal heads drain to the
    outlet; the third has crops, which a demand-sized off-take from the second river serves: the curve takes no
    share of that need."""
    nodes = [
        _node("o", "gauge", None),
        _node("a", "farm", "o", areaKm2=3),
        _node("ca", "farm", "o"),
        _node("b", "farm", "o", areaKm2=10),
        _node("cb", "farm", "o"),
        _node("u", "farm", "c", areaKm2=5, supplyRule="runOfRiver"),
        _node("c", "farm", "o", areaKm2=5),
        _node("cc", "farm", "o"),
    ]

    def canal(i, src, dst, unit, **kw) -> dict:
        t = {
            "id": i, "fromNodeId": src, "toNodeId": dst, "months": list(range(1, 13)), "maxRateM3s": 0.25,
            "dailyCapM3": None, "minStoragePct": 0, "enabled": True, "priority": 0, "source": "river",
            "handsOffM3Day": None, "handsOffEwr": False, "lossPct": 0, "sizing": "diversionCurve", "topUpDam": False,
            "diversionCoefficient": 2000, "diversionExponent": -0.9, "diversionMaxPct": 0.95,
            "diversionFlowUnit": unit, "diversionFlowBasis": "modelled",
        }
        t.update(kw)
        return t

    transfers = [
        canal("ka", "a", "ca", "L/s"),
        canal("kb", "b", "cb", "m3/s"),
        canal("kc", "c", "cc", "L/s", diversionFlowBasis="natural", handsOffM3Day=500, lossPct=0.1),
        # A demand-sized off-take into the same canal head: it alone splits the head's need (the curve takes no share).
        canal("kd", "b", "cc", "L/s", sizing="demand", maxRateM3s=0.05, priority=1,
              diversionCoefficient=None, diversionExponent=None, diversionMaxPct=None, diversionFlowUnit=None, diversionFlowBasis=None),
    ]
    crops, areas = _crop("u", 400000)
    areas.append({"nodeId": "cc", "cropId": "c", "areaM2": 100000})
    days = 160
    series = {"rain_catchment_mm": {"startDate": "2020-01-01", "values": [round(0.25 * k, 2) for k in range(days)]}}
    s = _settings(effectiveRainFraction=0)
    return {"settings": s, "model": {"nodes": nodes, "crops": crops, "cropAreas": areas, "transfers": transfers}, "series": series}


def _canal_rule(i, src, dst, **kw) -> dict:
    t = {
        "id": i, "fromNodeId": src, "toNodeId": dst, "months": list(range(1, 13)), "maxRateM3s": 0.1,
        "dailyCapM3": None, "minStoragePct": 0, "enabled": True, "priority": 0, "source": "river",
        "handsOffM3Day": None, "handsOffEwr": False, "lossPct": 0, "sizing": "capacity", "topUpDam": False,
    }
    t.update(kw)
    return t


def split_40_60_canal() -> dict:
    """A canal split between two destinations (§2.6, engine 1.114.0): a capacity-sized off-take of 0.1 m³/s with 15 %
    conveyance losses, 40 % to one unit and 60 % to another, and a hands-off flow of 300 m³/day; beside it a dam rule
    from a full dam split 30/70 into a nearly full dam and an empty one, so the first receiver's room cuts its share;
    and a one-curve rule split 25/75 whose largest share (70 %) always binds, so each piece takes its share of it.
    The rain rises over the run, so the river runs from below the hands-off flow to past the canal. Each piece is
    its own transfer_rule@<id>#<k> series: diverted, then the losses, then the split."""
    nodes = [
        _node("o", "gauge", None),
        _node("s", "farm", "o", areaKm2=8),
        _node("a", "farm", "o"),
        _node("b", "farm", "o"),
        _node("d", "farm", "o", damCapacityM3=20000, damInitialPct=1),
        _node("e", "farm", "o", damCapacityM3=2000, damInitialPct=0.95),
        _node("f", "farm", "o", damCapacityM3=20000, damInitialPct=0),
        _node("g", "farm", "o", areaKm2=4),
        _node("h", "farm", "o"),
        _node("i", "farm", "o"),
    ]
    transfers = [
        _canal_rule("k", "s", "a", lossPct=0.15, handsOffM3Day=300, destinations=[{"nodeId": "a", "pct": 0.4}, {"nodeId": "b", "pct": 0.6}]),
        _canal_rule("p", "d", "e", source="dam", sizing="demand", maxRateM3s=0.01, minStoragePct=0.2,
                    destinations=[{"nodeId": "e", "pct": 0.3}, {"nodeId": "f", "pct": 0.7}]),
        # One curve (as engine 1.113.0 stores it) whose largest share always binds (150 %, at most 70 %), split 25/75.
        _canal_rule("w", "g", "h", sizing="diversionCurve", diversionCoefficient=150, diversionExponent=0, diversionMaxPct=0.7,
                    diversionFlowUnit="m3/s", maxRateM3s=1, destinations=[{"nodeId": "h", "pct": 0.25}, {"nodeId": "i", "pct": 0.75}]),
    ]
    days = 120
    series = {"rain_catchment_mm": {"startDate": "2020-01-01", "values": [round(0.2 * k, 2) for k in range(days)]}}
    return {"settings": _settings(effectiveRainFraction=0), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": transfers}, "series": series}


def split_demand() -> dict:
    """A demand-sized off-take split 50/50 (§2.6, engine 1.114.0) between a unit with crops and one with none: the
    demand is the sum of the destinations' needs and the split still applies, so the cropped unit gets half of what
    its crops need from the canal and the other half arrives where nobody needs it and flows on. A second, unsplit
    demand-sized off-take also feeds the cropped unit, so its need is shared between the two by capacity first."""
    nodes = [
        _node("o", "gauge", None),
        _node("s", "farm", "o", areaKm2=10),
        _node("a", "farm", "o"),
        _node("b", "farm", "o"),
        _node("t", "farm", "o", areaKm2=2),
    ]
    transfers = [
        _canal_rule("k", "s", "a", sizing="demand", maxRateM3s=0.05, destinations=[{"nodeId": "a", "pct": 0.5}, {"nodeId": "b", "pct": 0.5}]),
        _canal_rule("q", "t", "a", sizing="demand", maxRateM3s=0.01),
    ]
    crops, areas = _crop("a", 300000)
    days = 120
    series = {"rain_catchment_mm": {"startDate": "2020-01-01", "values": [round(0.15 * k, 2) for k in range(days)]}}
    return {"settings": _settings(effectiveRainFraction=0), "model": {"nodes": nodes, "crops": crops, "cropAreas": areas, "transfers": transfers}, "series": series}


def monthly_formula_mix() -> dict:
    """A maximum or a formula by month (§2.6a, engine 1.114.0): a canal of 0.2 m³/s whose January and March take a
    formula (60 · x^-0.2 % of the river, x in m³/day, at most 90 %; and 150 % held to its largest share, 70 %) and
    whose February takes up to its maximum, split three ways 20/30/50; the run spans the three months, the rain
    rising each month, so each sees low and high flows. Beside it a rule stored as engine 1.113.0 did (one curve,
    every month) for comparison, and one whose March curve is incomplete (a = 0): it takes nothing all run."""
    nodes = [
        _node("o", "gauge", None),
        _node("s", "farm", "o", areaKm2=6),
        _node("a", "farm", "o"),
        _node("b", "farm", "o"),
        _node("c", "farm", "o"),
        _node("r", "farm", "o", areaKm2=6),
        _node("x", "farm", "o"),
        _node("q", "farm", "o", areaKm2=6),
        _node("y", "farm", "o"),
    ]
    jan = {"coefficient": 60, "exponent": -0.2, "maxPct": 0.9}
    mar = {"coefficient": 150, "exponent": 0, "maxPct": 0.7}
    months = [None] * 12
    months[3], months[5] = jan, mar  # water-year months: Oct = 0, so January = 3, March = 5; February (4) a maximum
    transfers = [
        _canal_rule("k", "s", "a", maxRateM3s=0.2, sizing="diversionCurve", monthlyDiversion=months, diversionFlowUnit="m3/day",
                    diversionFlowBasis="modelled",
                    destinations=[{"nodeId": "a", "pct": 0.2}, {"nodeId": "b", "pct": 0.3}, {"nodeId": "c", "pct": 0.5}]),
        _canal_rule("m", "r", "x", maxRateM3s=0.2, sizing="diversionCurve", diversionCoefficient=60, diversionExponent=-0.2,
                    diversionMaxPct=0.9, diversionFlowUnit="m3/day"),
        _canal_rule("z", "q", "y", maxRateM3s=0.2, sizing="diversionCurve", diversionFlowUnit="m3/day",
                    monthlyDiversion=[None, None, None, jan, None, {"coefficient": 0, "exponent": 0, "maxPct": None}] + [None] * 6),
    ]
    days = 90
    series = {"rain_catchment_mm": {"startDate": "2020-01-01", "values": [round(0.3 * (k % 30), 2) for k in range(days)]}}
    return {"settings": _settings(effectiveRainFraction=0), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": transfers}, "series": series}


def cap_before_licence() -> dict:
    """An allocation cap (§2.12a) on a farm whose only surface licence starts
    on 1 October 2020, the second of two water years: the first year has none
    of its allocations in force, so it isn't capped (engine >= 1.70.0; before,
    its budget was 0 and the farm took nothing), and its room column is blank.
    The dam starts full and holds far more than the crop asks, so the cap is
    all that limits the second year."""
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=1, damCapacityM3=1e7, damInitialPct=1)]
    crops, areas = _crop("f", 100000)
    alloc = [{
        "id": "a", "nodeId": "f", "waterSource": "surface", "volumeM3PerYear": 20000, "storageM3": None,
        "validFrom": "2020-10-01", "validTo": None, "months": [], "maxRateM3s": None,
    }]
    s = _settings(allocationMode="cap", effectiveRainFraction=0)
    return {"settings": s, "model": {"nodes": nodes, "crops": crops, "cropAreas": areas, "transfers": [], "allocations": alloc},
            "series": _dry(731, "2019-10-01")}


def cap_licence_from_september() -> dict:
    """An allocation cap (§2.12a) whose only licence starts on 1 September 2020,
    the last month of the run's first water year, and a second that ends on
    31 March 2022: the cap holds only on the days a licence is in force, and
    the use on the other days of the year doesn't count against its prorated
    budget (engine >= 1.70.0). Before, October-August's use spent September's
    30/365 share, so September took nothing. The dam is large and full."""
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=1, damCapacityM3=1e7, damInitialPct=1)]
    crops, areas = _crop("f", 100000)
    alloc = [
        {"id": "a", "nodeId": "f", "waterSource": "surface", "volumeM3PerYear": 30000, "storageM3": None,
         "validFrom": "2020-09-01", "validTo": "2022-03-31", "months": [], "maxRateM3s": None},
    ]
    s = _settings(allocationMode="cap", effectiveRainFraction=0)
    return {"settings": s, "model": {"nodes": nodes, "crops": crops, "cropAreas": areas, "transfers": [], "allocations": alloc},
            "series": _dry(1096, "2019-10-01")}


def full_allocation_gap_year() -> dict:
    """A full allocation (§2.12a) with one licence to 30 September 2020 and one
    from 1 October 2021: the 2020/21 water year between them has none in force,
    so the farm keeps its modelled demand there (factor 1, engine >= 1.70.0;
    before, 0, and the summary listed it scaled to 0 m³)."""
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=5, damCapacityM3=1e7, damInitialPct=1)]
    crops, areas = _crop("f", 200000)
    alloc = [
        {"id": "a", "nodeId": "f", "waterSource": "surface", "volumeM3PerYear": 20000, "storageM3": None,
         "validFrom": None, "validTo": "2020-09-30", "months": [], "maxRateM3s": None},
        {"id": "b", "nodeId": "f", "waterSource": "groundwater", "volumeM3PerYear": 15000, "storageM3": None,
         "validFrom": "2021-10-01", "validTo": None, "months": [], "maxRateM3s": None},
    ]
    s = _settings(allocationMode="fullAllocation", apanMm=[150] * 12, effectiveRainFraction=0)
    return {"settings": s, "model": {"nodes": nodes, "crops": crops, "cropAreas": areas, "transfers": [], "allocations": alloc},
            "series": _dry(1096, "2019-10-01")}


def offtake_into_capped_unit() -> dict:
    """A demand-sized river off-take with 20 % losses into a farm under an
    allocation cap of 6 000 m³ a year at most 150 m³/day (§2.6a, §2.12a): the
    rule sizes to the demand the cap still allows, MIN(demand, the room), and
    grosses that up for the losses (engine >= 1.70.0; before, it sized to the
    whole demand, the rest flowed on below the farm and its losses left the
    catchment). The room runs out partway through."""
    nodes = [_node("o", "gauge", None), _node("s", "farm", "o", areaKm2=3), _node("d", "farm", "o", areaKm2=0.1)]
    crops, areas = _crop("d", 100000)
    alloc = [{
        "id": "a", "nodeId": "d", "waterSource": "surface", "volumeM3PerYear": 6000, "storageM3": None,
        "validFrom": None, "validTo": None, "months": [], "maxRateM3s": 150 / 86400,
    }]
    transfers = [{
        "id": "c", "fromNodeId": "s", "toNodeId": "d", "months": list(range(1, 13)), "maxRateM3s": 5000 / 86400,
        "dailyCapM3": None, "minStoragePct": 0, "enabled": True, "priority": 0, "source": "river",
        "handsOffM3Day": None, "handsOffEwr": False, "lossPct": 0.2, "sizing": "demand", "topUpDam": False,
    }]
    s = _settings(allocationMode="cap", effectiveRainFraction=0)
    return {"settings": s, "model": {"nodes": nodes, "crops": crops, "cropAreas": areas, "transfers": transfers, "allocations": alloc},
            "series": _steady(90, 6.0, "2020-10-01")}


def outage_reading_set_aside() -> dict:
    """A 30 mm reading after 150 blank days (a logger back from a fault,
    issue #393 item 11 (b)). Bias-corrected CHIRPS rains 2 mm a day over the
    outage and nothing on the reading day or either side of it. Engine
    ≥ 1.70.0: more than 7 blank days end the run, so there is no window; the
    reading passes the tests read over the outage's last 92 days and is set
    aside: CHIRPS fills its day (0 mm) and the outage alike. Spreading it
    (≤ 1.69.0) would put 30 mm over 93 days in place of ~184 mm of CHIRPS;
    keeping it would put 30 mm on the reading day."""
    days = 200
    reading = 170
    catch = [None] * days
    for j in range(reading - 150):
        catch[j] = 0.0
    catch[reading] = 30.0
    for j in range(reading + 1, days):
        catch[j] = 1.0
    ch = [0.0] * days
    for j in range(reading - 150, reading - 1):
        ch[j] = 2.0
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=5)]
    series = {
        "rain_catchment_mm": {"startDate": "2020-01-01", "values": catch},
        "rain_chirps_mm": {"startDate": "2020-01-01", "values": ch},
    }
    return {"settings": _settings(), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}


def short_blank_run_window() -> dict:
    """A 40 mm reading after 4 zeros and 7 blank days (a holiday gauge): the
    blank stretch is 7 days, not more, so it is a run, and (engine ≥ 1.84.0)
    only those 7 blanks after the last 0: the 8-day window is spread by
    CHIRPS (4 mm a day over the gap, none on the reading day ± 1). With 8
    blanks it would be an outage and the reading would be set aside instead;
    counting the zeros too (up to 1.83.0) would make 11 days, an outage
    under that mutant."""
    days = 60
    reading = 30
    catch = [0.0] * days
    for j in range(reading - 7, reading):
        catch[j] = None
    catch[reading] = 40.0
    ch = [0.0] * days
    for j in range(reading - 11, reading - 1):
        ch[j] = 4.0
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=5)]
    series = {
        "rain_catchment_mm": {"startDate": "2020-01-01", "values": catch},
        "rain_chirps_mm": {"startDate": "2020-01-01", "values": ch},
    }
    return {"settings": _settings(), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}


def flagged_zero_run_outage() -> dict:
    """A 40 mm reading after a 200-day zero run that §2.4c flags (no
    climatology in a 400-day record, so 180 days in any season) and fills
    from CHIRPS (3 mm a day over the run, none on the reading day or either
    side). Engine ≥ 1.84.0 (issue #523 A2, provisional): the flagged zeros
    read as blank for §2.4d, so more than 7 of them are an outage and the
    reading is set aside: CHIRPS fills its day (0 mm) like the run's. Kept as
    a reading the zeros would end the run, and the 40 mm would stay on its
    day beside the run's CHIRPS fill, counting that rain twice."""
    days = 400
    reading = 200
    catch = [0.0] * reading + [40.0] + [1.0] * (days - reading - 1)
    ch = [3.0] * (reading - 1) + [0.0] * 3 + [0.0] * (days - reading - 2)
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=5)]
    series = {
        "rain_catchment_mm": {"startDate": "2020-01-01", "values": catch},
        "rain_chirps_mm": {"startDate": "2020-01-01", "values": ch},
    }
    return {"settings": _settings(), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}


def offtake_release_keep_and_floor() -> dict:
    """Engine 1.70.0 (issue #90 Q26, Q27; §2.6a). (1) An off-take of up to
    20 000 m³/day from a farm whose dam (off the river, nothing flows into it)
    has a pass-inflow release targeting 1 500 m³/day leaves the target in the
    river: it takes only the flow above 1 500. The rain rises over the run, so
    the flow crosses the target on some days and is well above it on others.
    (2) A demand-sized off-take from a larger source tops up a 5 000 m³ dam
    held near its dead storage (2 750, dead 2 500) with a fixed release of
    400 m³/day: its room counts the release in full, 5 000 − 2 750 + 400, so
    the dam ends the first day full (the floor, MIN(400, 2 750 − 2 500) = 250,
    would leave it 150 short)."""
    nodes = [
        _node("o", "gauge", None),
        _node("s", "farm", "o", areaKm2=3, damCapacityM3=1000, damInitialPct=1, damReleaseRule="passInflow", damReleaseM3Day=[1500] * 12),
        _node("c", "farm", "o", areaKm2=0.1),
        _node("s2", "farm", "o", areaKm2=30),
        _node("d", "farm", "o", areaKm2=0.1, damCapacityM3=5000, damInitialPct=0.55, damMinPct=0.5, damReleaseRule="fixed", damReleaseM3Day=[400] * 12),
    ]

    def ot(i, a, b, sizing, top_up):
        return {
            "id": i, "fromNodeId": a, "toNodeId": b, "months": list(range(1, 13)), "maxRateM3s": 20000 / 86400,
            "dailyCapM3": None, "minStoragePct": 0, "enabled": True, "priority": 0, "source": "river",
            "handsOffM3Day": None, "handsOffEwr": False, "lossPct": 0, "sizing": sizing, "topUpDam": top_up,
        }

    transfers = [ot("t", "s", "c", "capacity", False), ot("u", "s2", "d", "demand", True)]
    days = 150
    series = {"rain_catchment_mm": {"startDate": "2020-01-01", "values": [round(0.2 * k, 1) for k in range(days)]}}
    return {"settings": _settings(), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": transfers}, "series": series}


def dam_rules_rationing_and_release() -> dict:
    """Engine 1.70.0 (issue #90 Q25, Q26; §2.6): two dam rules of one priority
    from a 5 000 m³ dam that runs dry, limits 3 000 and 1 000: they share what
    is left 3 : 1 (each asks its limit, never capped at the free water, which
    would make it 1 : 1 on the second day). A third rule fills a 1 000 m³ dam
    held near its dead storage (500, dead 400) that releases 300 m³/day: its
    room counts the release in full, 1 000 − 500 + 300 = 800, so the dam ends
    full (the floor, MIN(300, 500 − 400) = 100, would leave it at 800). And
    (engine 1.70.0's rounds) an empty source beside a full one into one
    receiver: the full one fills the room; one source into three receivers
    whose rooms fill one after another: the water a filled receiver couldn't
    take is offered to the others again, twice over."""
    nodes = [
        _node("o", "gauge", None),
        _node("s", "farm", "o", areaKm2=1, damCapacityM3=5000, damInitialPct=1),
        _node("a", "farm", "o", damCapacityM3=1e6),
        _node("b", "farm", "o", damCapacityM3=1e6),
        _node("s2", "farm", "o", damCapacityM3=1e6, damInitialPct=1),
        _node("d", "farm", "o", damCapacityM3=1000, damInitialPct=0.5, damMinPct=0.4, damReleaseRule="fixed", damReleaseM3Day=[300] * 12),
    ]
    # An empty source beside a full one into one receiver (room 400): the full one fills it. One source of 900
    # into rooms of 100, 350 and 2 000: room a source couldn't fill is offered again, twice (100, 350, 450).
    nodes += [
        _node("e1", "farm", "o", damCapacityM3=1000, damInitialPct=0),
        _node("e2", "farm", "o", damCapacityM3=5000, damInitialPct=1),
        _node("r", "farm", "o", damCapacityM3=1000, damInitialPct=0.6),
        _node("w", "farm", "o", damCapacityM3=900, damInitialPct=1),
        _node("r1", "farm", "o", damCapacityM3=1000, damInitialPct=0.9),
        _node("r2", "farm", "o", damCapacityM3=1000, damInitialPct=0.65),
        _node("r3", "farm", "o", damCapacityM3=5000, damInitialPct=0.6),
    ]
    transfers = [
        _rule("ta", "s", "a", 3000, 0), _rule("tb", "s", "b", 1000, 0), _rule("td", "s2", "d", 100000, 0),
        _rule("te1", "e1", "r", 300, 0), _rule("te2", "e2", "r", 500, 0),
        _rule("tw1", "w", "r1", 1000, 0), _rule("tw2", "w", "r2", 1000, 0), _rule("tw3", "w", "r3", 1000, 0),
    ]
    return {"settings": _settings(), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": transfers}, "series": _dry(4)}


def transfer_out_of_catchment() -> dict:
    """Engine 1.86.0 (issue #523 B5, §2.6): a dam rule out of the catchment
    (toNodeId null) runs as any dam rule, but no unit receives it, so it has
    no room to fill. From a full 1 000 m³ dam keeping 50 %: rule xo (out, 300
    m³/day) and rule xi (into x's empty dam, 300 m³/day) share the 500 m³
    above the reserve pro rata, 250 each on day 0, nothing after. A second
    source t (1 000 m³, full) sends out at priority 0, 400 m³/day keeping 20 %,
    and into y (room 100) at priority 1: day 0 out 400 and y 100 (its room);
    day 1 out the 300 left above the reserve, y nothing (no room, none free)."""
    nodes = [
        _node("o", "gauge", None),
        _node("s", "farm", "o", areaKm2=1, damCapacityM3=1000, damInitialPct=1),
        _node("x", "farm", "o", areaKm2=1, damCapacityM3=100000, damInitialPct=0),
        _node("t", "farm", "o", areaKm2=1, damCapacityM3=1000, damInitialPct=1),
        _node("y", "farm", "o", areaKm2=1, damCapacityM3=1000, damInitialPct=0.9),
    ]
    rules = [
        _rule("xo", "s", None, 300, 0.5),
        _rule("xi", "s", "x", 300, 0.5),
        _rule("to", "t", None, 400, 0.2),
        _rule("ty", "t", "y", 400, 0.2, priority=1),
    ]
    return {"settings": _settings(), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": rules}, "series": _dry(4)}


def transfer_out_of_catchment_cap() -> dict:
    """Engine-audit.md X1 (decided 2026-10-12): water pumped out of the
    catchment is its source unit's surface use, so under an allocation cap it
    is held to the source's surface room. s (1 000 m³, full, keeping 50 %) has
    250 m³ a year. Priority 0: the source shares its 500 m³ above the reserve
    among xo1 out (100 m³/day), xo2 out (300) and xi into x's empty dam (300);
    the two rules out share the 250 of room 1 : 3 (62.5 and 187.5), and xi
    (water into a dam is not use) gets the 250 m³ of dam water they leave.
    Priority 1: xo3 out 50 m³/day finds no room left, and from day 1 nothing
    moves out of s (the room is spent). t (2 000 m³, full, keeping 20 %) has
    1 000 m³ a year: its rule out (100 m³/day) runs ten days, until the volume
    is spent, with 600 m³ still above its reserve."""
    nodes = [
        _node("o", "gauge", None),
        _node("s", "farm", "o", areaKm2=1, damCapacityM3=1000, damInitialPct=1, pctUpstreamToDam=1),
        _node("x", "farm", "o", areaKm2=1, damCapacityM3=100000, damInitialPct=0),
        _node("t", "farm", "o", areaKm2=1, damCapacityM3=2000, damInitialPct=1, pctUpstreamToDam=1),
    ]
    rules = [
        _rule("xo1", "s", None, 100, 0.5),
        _rule("xo2", "s", None, 300, 0.5),
        _rule("xi", "s", "x", 300, 0.5),
        _rule("xo3", "s", None, 50, 0.5, priority=1),
        _rule("to", "t", None, 100, 0.2),
    ]
    alloc = [
        {"id": "as", "nodeId": "s", "waterSource": "surface", "volumeM3PerYear": 250, "storageM3": None,
         "validFrom": None, "validTo": None, "months": [], "maxRateM3s": None},
        {"id": "at", "nodeId": "t", "waterSource": "surface", "volumeM3PerYear": 1000, "storageM3": None,
         "validFrom": None, "validTo": None, "months": [], "maxRateM3s": None},
    ]
    return {"settings": _settings(allocationMode="cap"), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": rules, "allocations": alloc},
            "series": _dry(14, "2020-10-01")}


def transfer_out_of_catchment_cap_river() -> dict:
    """Engine-audit.md X1 beside the river (§2.7j): water a dam rule pumps out
    of the catchment is surface use settled before the unit's own sources, so
    a river abstraction under the cap shares only what the rule out left. s
    (1 000 m³, full, keeping 50 %, off the river) has 400 m³ a year; its rule
    out takes 300 m³ on day 0, and its houses (200 m³/day from the river,
    which its runoff keeps running) get the 100 m³ left, then nothing, the
    volume spent. Counting the river take against the room without the water
    sent out would give them 200 m³ on day 0 and spend 500 m³ of a 400 m³
    licence."""
    nodes = [
        _node("o", "gauge", None),
        _node("s", "farm", "o", areaKm2=5, damCapacityM3=1000, damInitialPct=1),
    ]
    objs = [
        {"id": "h", "nodeId": "s", "name": "houses", "category": "domestic", "sizing": "perUnit", "monthlyM3Day": None,
         "count": 1000, "litresPerUnitDay": 200, "lossPct": 0, "monthlyFactor": None, "population": None,
         "returnPct": 0, "priority": "first", "destination": "internal", "enabled": True, "note": "",
         "waterSource": "river", "riverPumpM3Day": None, "riverPoolM3": None},
    ]
    alloc = [
        {"id": "as", "nodeId": "s", "waterSource": "surface", "volumeM3PerYear": 400, "storageM3": None,
         "validFrom": None, "validTo": None, "months": [], "maxRateM3s": None},
    ]
    return {"settings": _settings(allocationMode="cap"),
            "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": [_rule("xo", "s", None, 300, 0.5)],
                      "demandObjects": objs, "allocations": alloc},
            "series": {"rain_catchment_mm": {"startDate": "2020-10-01", "values": [20.0] * 6}}}


# Runoff from each unit's own rain (§2.4h, engine >= 1.78.0).


def _wave(start: dt.date, n: int, k: int, scale: float = 1.0) -> list:
    """Invented daily rain: a wet day every few days, a different depth each
    year, so annual totals differ from year to year."""
    out = []
    for i in range(n):
        d = start + dt.timedelta(days=i)
        out.append(round(scale * ((i * 7 + k) % 11) * (1 + 0.3 * (d.year % 4)), 1) if (i + k) % 3 == 0 else 0.0)
    return out


def unit_rain_rules() -> dict:
    """Eleven years of rain and eight farms under per-unit rain (gauge MAP
    600 mm), one per point of the forcing rule: u1 its own gauge (gaps filled
    by its CHIRPS at its MAP, then the gauge × its MAP ratio, then the
    catchment's rain × the ratio); u2 the gauge × a MAP ratio clamped to 4,
    its CHIRPS filling the gauge's gap and its negative reading not (the
    reading runs as 0); u3 its CHIRPS at its MAP, u8 at a MAP factor clamped
    to 4; u4 its CHIRPS without a MAP
    (the catchment's monthly factors); u5 a MAP but no complete CHIRPS year
    (the factors too); u6 an own gauge with only negative values (no reading:
    rule 2, the gauge × the ratio before its CHIRPS); u7 nothing of its own (the catchment forcing);
    z a farm without area with a gauge of its own (not a land unit). A
    six-day forecast tail ends the run: × the ratio on u1, u2 and u6, × 1 on
    the rest. catchmentAreaKm2 is ignored (the units' areas sum). The MAP
    period, 2010–2019, holds ten of the eleven complete years (issue #500
    item 4's minimum): u3's CHIRPS MAP factor averages those ten only, while
    u1's and u2's CHIRPS, with a gap in 2015, have nine there and average
    every complete year of the record."""
    start = dt.date(2009, 1, 1)
    k = (dt.date(2014, 1, 1) - start).days + 1  # the 2014 indices below from 2009, a multiple of 3 so _wave's wet days stay put
    n = (dt.date(2019, 12, 31) - start).days + 1
    catch: list = _wave(start, n, 0)
    for j in range(k + 400, k + 420):
        catch[j] = None
    catch[k + 602] = -3.0  # u2's CHIRPS rains that day
    catch[k + 603] = 12.0
    chirps = [round(v * 0.8, 2) for v in _wave(start, n, 1)]
    series: dict = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": catch},
        "rain_chirps_mm": {"startDate": start.isoformat(), "values": chirps},
        "rain_forecast_mm": {"startDate": "2020-01-01", "values": [4.0, 0.0, 9.0, 1.0, 0.0, 6.0]},
    }
    own1: list = _wave(start, n, 2, 1.3)
    for j in list(range(k + 100, k + 130)) + list(range(k + 395, k + 425)):
        own1[j] = None
    own1[k + 705] = -2.0  # a no-data code on a day u1's CHIRPS rains
    ch1: list = _wave(start, n, 3, 0.9)
    for j in range(k + 390, k + 410):
        ch1[j] = None
    ch2: list = _wave(start, n, 4, 1.1)
    for j in range(k + 405, k + 415):
        ch2[j] = None
    ch5: list = _wave(start, n, 5)
    for y in range(11):
        ch5[y * 365 + 100] = None
    series["rain_catchment_mm@u1"] = {"startDate": start.isoformat(), "values": own1}
    series["rain_chirps_mm@u1"] = {"startDate": start.isoformat(), "values": ch1}
    series["rain_chirps_mm@u2"] = {"startDate": start.isoformat(), "values": ch2}
    series["rain_chirps_mm@u3"] = {"startDate": start.isoformat(), "values": _wave(start, n, 6, 0.7)}
    series["rain_chirps_mm@u4"] = {"startDate": start.isoformat(), "values": _wave(start, n, 7, 1.2)}
    series["rain_chirps_mm@u5"] = {"startDate": start.isoformat(), "values": ch5}
    series["rain_catchment_mm@u6"] = {"startDate": start.isoformat(), "values": [-9999.0] * 50}
    series["rain_chirps_mm@u6"] = {"startDate": start.isoformat(), "values": _wave(start, n, 9, 0.6)}
    series["rain_chirps_mm@u8"] = {"startDate": start.isoformat(), "values": _wave(start, n, 10)}
    series["rain_catchment_mm@z"] = {"startDate": start.isoformat(), "values": _wave(start, n, 8, 3)}
    src = {"mapSource": "invented"}
    nodes = [
        _node("o", "gauge", None),
        _node("u1", "farm", "o", areaKm2=3, mapMm=800, **src),
        _node("u2", "farm", "u1", areaKm2=2, mapMm=3000, **src),
        _node("u3", "farm", "o", areaKm2=4, mapMm=900, **src),
        _node("u4", "farm", "o", areaKm2=1.5),
        _node("u5", "farm", "o", areaKm2=2.5, mapMm=700, **src),
        _node("u6", "farm", "o", areaKm2=1, mapMm=450, **src),
        _node("u7", "farm", "o", areaKm2=5),
        _node("u8", "farm", "o", areaKm2=0.5, mapMm=11000, **src),
        _node("z", "farm", "o", areaKm2=0, mapMm=500, **src),
    ]
    s = _settings(
        gr4j={"x1": 300, "x2": -0.5, "x3": 80, "x4": 1.8, "warmupDays": 400},
        calibration={"rainThresholdMm": 2, "catchmentAreaKm2": 50},
        unitRain={"mode": "perUnit", "gaugeMapMm": 600, "gaugeMapSource": "invented", "mapPeriod": {"start": "2010-01-01", "end": "2019-12-31"}},
    )
    return {"settings": s, "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}


def unit_rain_forecast_warmup() -> dict:
    """The forecast-tail warm-up probe under per-unit rain: 40 days of
    records, 6 forecast days and a 365-day warm-up. Each unit's warm-up
    cycles its 40 historical days only, never the tail (§2.4h, §2.4f); one
    unit on its own gauge, one on the gauge × its MAP ratio."""
    doc = forecast_tail_warmup()
    rain = doc["series"]["rain_catchment_mm"]["values"]
    doc["series"]["rain_catchment_mm@f"] = {"startDate": "2020-01-01", "values": [v * 1.5 for v in rain]}
    doc["model"]["nodes"].append(_node("h", "farm", "o", areaKm2=3, mapMm=900, mapSource="invented"))
    doc["settings"]["unitRain"] = {"mode": "perUnit", "gaugeMapMm": 600, "gaugeMapSource": "invented"}
    return doc


def unit_rain_map_period() -> dict:
    """CHIRPS MAP factors (§2.4h rule 3) over six complete calendar years
    and a MAP period holding two of them: fewer than 10, so units a and b
    average every complete year of the record; a third unit's CHIRPS reads 0 on every day of its complete years (a mean
    annual rain of 0) and rains in its incomplete last one. Engine 1.78.0
    ran it raw (this probe settled that); issue #500 item 7a makes such
    CHIRPS unusable, so unit c runs on the catchment's rain (× 1, no gauge
    MAP) on every day, its incomplete year's rainy CHIRPS days too. A
    complete year of 0 mm among rainy ones still counts in the mean."""
    start = dt.date(2014, 1, 1)
    n = (dt.date(2019, 12, 31) - start).days + 1
    series: dict = {"rain_catchment_mm": {"startDate": start.isoformat(), "values": _wave(start, n, 0)}}
    series["rain_chirps_mm@a"] = {"startDate": start.isoformat(), "values": _wave(start, n, 1)}
    series["rain_chirps_mm@b"] = {"startDate": start.isoformat(), "values": _wave(start, n, 2)}
    zero = [0.0] * n
    zero[n - 10] = None
    for j in range(n - 300, n - 11):
        zero[j] = 5.0 if j % 4 == 0 else 0.0
    series["rain_chirps_mm@c"] = {"startDate": start.isoformat(), "values": zero}
    dry_first: list = _wave(start, n, 3)
    for j in range(365):
        dry_first[j] = 0.0
    series["rain_chirps_mm@d"] = {"startDate": start.isoformat(), "values": dry_first}
    src = {"mapSource": "invented"}
    nodes = [
        _node("o", "gauge", None),
        _node("a", "farm", "o", areaKm2=3, mapMm=700, **src),
        _node("b", "farm", "o", areaKm2=2, mapMm=500, **src),
        _node("c", "farm", "o", areaKm2=1, mapMm=500, **src),
        _node("d", "farm", "o", areaKm2=1, mapMm=600, **src),
    ]
    s = _settings(unitRain={"mode": "perUnit", "mapPeriod": {"start": "2015-01-01", "end": "2016-12-31"}})
    return {"settings": s, "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}


def unit_rain_no_land_unit() -> dict:
    """Per-unit rain with no land unit (the one farm has no area) and a
    catchmentAreaKm2 set. Read literally, §2.4h makes the catchment area the
    land units' areas summed, 0, which §2.4a refuses; the engine instead runs
    GR4J on the catchment rain over catchmentAreaKm2, with a warning, as if
    the setting were off. Not in the docs until this probe; now in §2.4h."""
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=0)]
    s = _settings(calibration={"rainThresholdMm": 2, "catchmentAreaKm2": 25}, unitRain={"mode": "perUnit"})
    return {"settings": s, "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": _steady(30, 4.0)}


def unit_rain_reference() -> dict:
    """The reference gauge (§2.4h, engine >= 1.80.0) at its edges: the
    catchment gauge against unit r's cell, the gauge × 0.5 (factor 2) except
    January with exactly 90 shared days (fits), February with 89 (factor 1),
    March under 50 mm of CHIRPS (factor 1) and July × 0.15 (clamped to 4),
    and a no-data code. Since issue #500 item 1a each unit's CHIRPS is
    v × f[month] × k_unit, k_unit = clamp(unit MAP ÷ its mean annual
    (CHIRPS × f)) over every complete year (six, fewer than 10 in the MAP
    period): a's MAP of 3000 mm gives k_unit ≈ 2.25 (inside the clamp, so
    no longer the clamped 3000 ÷ 500 ratio), b has no MAP (the factors
    alone), the reference unit r is levelled to its own MAP too (k ≈ 0.38,
    no longer 1), g's own gauge has gaps its levelled CHIRPS fills."""
    start = dt.date(2014, 1, 1)
    n = (dt.date(2019, 12, 31) - start).days + 1
    gauge = _wave(start, n, 0)
    cell: list = []
    jan = feb = 0
    for i, g in enumerate(gauge):
        d = start + dt.timedelta(days=i)
        v = round(g * (0.15 if d.month == 7 else 0.05 if d.month == 3 else 0.5), 2)
        if d.month == 1:
            jan += 1
            v = v if jan <= 90 else None
        if d.month == 2:
            feb += 1
            v = v if feb <= 89 else None
        cell.append(v)
    cell[200] = -9999.0
    own_g: list = _wave(start, n, 4, 1.2)
    for j in range(30, 70):
        own_g[j] = None
    series: dict = {"rain_catchment_mm": {"startDate": start.isoformat(), "values": gauge}}
    series["rain_chirps_cell_mm@r"] = {"startDate": start.isoformat(), "values": cell}
    for k, uid in enumerate(["r", "a", "b", "g"]):
        series[f"rain_chirps_mm@{uid}"] = {"startDate": start.isoformat(), "values": _wave(start, n, k + 1, 0.6 + 0.1 * k)}
    series["rain_catchment_mm@g"] = {"startDate": start.isoformat(), "values": own_g}
    src = {"mapSource": "invented"}
    nodes = [
        _node("o", "gauge", None),
        _node("r", "farm", "o", areaKm2=2, mapMm=500, **src),
        _node("a", "farm", "o", areaKm2=3, mapMm=3000, **src),
        _node("b", "farm", "o", areaKm2=1),
        _node("g", "farm", "o", areaKm2=1.5, mapMm=650, **src),
    ]
    s = _settings(unitRain={"mode": "perUnit", "reference": {"gauge": "rain_catchment_mm", "unitId": "r"}})
    return {"settings": s, "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}


def unit_rain_reference_not_land() -> dict:
    """A reference unit without area (not a land unit): no cell to fit on,
    so the units' CHIRPS is levelled as without a reference (§2.4h). The
    catchment has CHIRPS here, so b (no MAP) takes its §2.4b factors: with
    factors of 1 the reference would equal rule 3 on every unit with a MAP
    (k_unit is then the MAP factor), so only b tells the two apart."""
    doc = unit_rain_reference()
    start = dt.date(2014, 1, 1)
    n = len(doc["series"]["rain_catchment_mm"]["values"])
    doc["series"]["rain_chirps_mm"] = {"startDate": start.isoformat(), "values": [round(v * 0.7, 2) for v in _wave(start, n, 9)]}
    doc["model"]["nodes"].append(_node("z", "farm", "o", areaKm2=0, mapMm=500, mapSource="invented"))
    doc["series"]["rain_chirps_cell_mm@z"] = doc["series"].pop("rain_chirps_cell_mm@r")
    doc["settings"]["unitRain"]["reference"] = {"gauge": "rain_catchment_mm", "unitId": "z"}
    return doc


def baseflow_loss_and_gain() -> dict:
    """A unit's base-flow loss and gain (§2.6b, engine >= 1.86.0): unit a
    loses up to 3 000 m³/day of its own runoff, all of it on the dry days, and
    sends half of what is left into its dam; unit b gains 500 m³/day from
    outside the catchment on every day, rain or not, and a priority user
    below both takes from the river. The runoff column stays natural × share;
    the split, the dam, the priority pass and the outflow read I − MIN(loss,
    I) + gain. Read on the gross runoff instead, or with the loss uncapped,
    the dam and the user's take differ."""
    days = 120
    rain = [0.0] * days
    for t in range(days):
        if t % 9 in (0, 1):
            rain[t] = 25.0 if t % 27 < 9 else 8.0
    nodes = [
        _node("o", "gauge", None),
        _node("p", "user", "o", userDemandM3Day=[1500] * 12, userPriority="senior"),
        _node("a", "farm", "p", areaKm2=6, pctRunoffToDam=0.5, damCapacityM3=40000, damInitialPct=0.2, baseflowLossM3Day=3000),
        _node("b", "farm", "p", areaKm2=2, baseflowGainM3Day=500),
    ]
    s = _settings(gr4j={"x1": 250, "x2": 0, "x3": 60, "x4": 1.5, "warmupDays": 0})
    return {"settings": s, "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": {"rain_catchment_mm": {"startDate": "2020-01-01", "values": rain}}}
# Issue #500's decisions (operator, 2026-10-09; built in engine 1.84.x+): k_unit, the
# 10-year minimum, unusable CHIRPS, the CHIRPS-GEFS forecast, checked gauges.

WET = (11, 12, 1, 2, 3, 4)


def _season(start: dt.date, n: int, k: int, scale: float = 1.0) -> list:
    """_wave with a wet season (November to April × 2, the rest × 0.5), so
    §2.10a's six wettest months are November to April."""
    return [
        round(v * (2 if (start + dt.timedelta(days=i)).month in WET else 0.5), 1)
        for i, v in enumerate(_wave(start, n, k, scale))
    ]


def _idx(start: dt.date, y: int, m: int, d: int) -> int:
    return (dt.date(y, m, d) - start).days


def _net(nodes: list, series: dict, **settings) -> dict:
    return {"settings": _settings(**settings), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}


def unit_rain_reference_kunit() -> dict:
    """k_unit and the 10-year minimum under a reference gauge (issue #500
    items 1a, 4, 7a). Twelve years (2008–2019), MAP period 2010–2019 (ten
    complete years). The cell is the catchment gauge × 0.5 (factor 2), × 0.1
    in May (factor 10, clamped to 4) and absent in June (factor 1), so k_unit
    has to make up the clamped and defaulted months. p: complete CHIRPS in
    all twelve years, its 2008–2009 × 3 wetter, so k_unit averages the ten
    MAP-period years only; q: a gap in 2012 leaves nine there, so every
    complete year (eleven); n: a gap in every year, no complete year, so the
    factors alone (k = 1) though it has a MAP; z: complete years of 0 mm and
    rain in its incomplete last year: unusable, so the catchment's rain (× 1)
    on every day; t: a MAP of 40 mm, k_unit clamped to 0.25; r: the
    reference unit, levelled to its own MAP."""
    start = dt.date(2008, 1, 1)
    n = (dt.date(2019, 12, 31) - start).days + 1
    gauge = _wave(start, n, 0)
    cell: list = []
    for i, g in enumerate(gauge):
        m = (start + dt.timedelta(days=i)).month
        cell.append(None if m == 6 else round(g * (0.1 if m == 5 else 0.5), 2))
    series: dict = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": gauge},
        "rain_chirps_cell_mm@r": {"startDate": start.isoformat(), "values": cell},
    }
    two = _idx(start, 2010, 1, 1)
    p_ch = [round(v * (3 if i < two else 1), 2) for i, v in enumerate(_wave(start, n, 1, 0.7))]
    q_ch = _wave(start, n, 2, 0.8)
    q_ch[_idx(start, 2012, 7, 4)] = None
    n_ch = _wave(start, n, 3)
    for y in range(12):
        n_ch[y * 365 + 40] = None
    z_ch = [0.0] * n
    z_ch[n - 5] = None
    for j in range(n - 200, n - 6):
        z_ch[j] = 6.0 if j % 4 == 0 else 0.0
    series["rain_chirps_mm@p"] = {"startDate": start.isoformat(), "values": p_ch}
    series["rain_chirps_mm@q"] = {"startDate": start.isoformat(), "values": q_ch}
    series["rain_chirps_mm@n"] = {"startDate": start.isoformat(), "values": n_ch}
    series["rain_chirps_mm@z"] = {"startDate": start.isoformat(), "values": z_ch}
    series["rain_chirps_mm@t"] = {"startDate": start.isoformat(), "values": _wave(start, n, 4)}
    series["rain_chirps_mm@r"] = {"startDate": start.isoformat(), "values": _wave(start, n, 5, 0.9)}
    src = {"mapSource": "invented"}
    nodes = [
        _node("o", "gauge", None),
        _node("r", "farm", "o", areaKm2=2, mapMm=650, **src),
        _node("p", "farm", "o", areaKm2=3, mapMm=700, **src),
        _node("q", "farm", "o", areaKm2=1, mapMm=800, **src),
        _node("n", "farm", "o", areaKm2=1, mapMm=900, **src),
        _node("z", "farm", "o", areaKm2=1, mapMm=500, **src),
        _node("t", "farm", "o", areaKm2=0.5, mapMm=40, **src),
    ]
    ur = {"mode": "perUnit", "mapPeriod": {"start": "2010-01-01", "end": "2019-12-31"}, "reference": {"gauge": "rain_catchment_mm", "unitId": "r"}}
    return _net(nodes, series, unitRain=ur)


def unit_rain_chirps_driver(point: str = "reference") -> dict:
    """CHIRPS as a unit's driver (§2.4h, engine 1.114.0, the operator
    2026-11-03). Eight years (2012–2019), MAP period 2012–2019. `point`:
    'reference', a reference gauge at r (the cell the gauge × 0.5);
    'bias', the catchment's CHIRPS (the gauge × 0.5 in the wet months, × 0.8
    in the rest) for §2.4b's factors, no reference; 'none', neither. Units:
    a raw, with a gauge of its own too (not read); b bias with a MAP; c bias
    without a MAP; d raw without a MAP; e raw with a MAP 40 mm (k clamped);
    r not set, the control (the reference unit under 'reference')."""
    start = dt.date(2012, 1, 1)
    n = (dt.date(2019, 12, 31) - start).days + 1
    gauge = _season(start, n, 0)
    series: dict = {"rain_catchment_mm": {"startDate": start.isoformat(), "values": gauge}}
    if point == "reference":
        series["rain_chirps_cell_mm@r"] = {"startDate": start.isoformat(), "values": [round(g * 0.5, 2) for g in gauge]}
    if point == "bias":
        series["rain_chirps_mm"] = {"startDate": start.isoformat(), "values": [round(g * (0.5 if (start + dt.timedelta(days=i)).month in WET else 0.8), 2) for i, g in enumerate(gauge)]}
    for k, u in enumerate("abcder"):
        series[f"rain_chirps_mm@{u}"] = {"startDate": start.isoformat(), "values": _season(start, n, k + 1, 0.6 + 0.1 * k)}
    series["rain_catchment_mm@a"] = {"startDate": start.isoformat(), "values": _season(start, n, 9, 1.4)}
    src = {"mapSource": "invented"}
    nodes = [
        _node("o", "gauge", None),
        _node("a", "farm", "o", areaKm2=2, mapMm=700, **src),
        _node("b", "farm", "o", areaKm2=3, mapMm=850, **src),
        _node("c", "farm", "o", areaKm2=1),
        _node("d", "farm", "o", areaKm2=1),
        _node("e", "farm", "o", areaKm2=0.5, mapMm=40, **src),
        _node("r", "farm", "o", areaKm2=2, mapMm=650, **src),
    ]
    ur: dict = {
        "mode": "perUnit",
        "mapPeriod": {"start": "2012-01-01", "end": "2019-12-31"},
        "chirpsUnits": {"a": {"correction": "raw"}, "b": {"correction": "bias"}, "c": {"correction": "bias"}, "d": {"correction": "raw"}, "e": {"correction": "raw"}},
    }
    if point == "reference":
        ur["reference"] = {"gauge": "rain_catchment_mm", "unitId": "r"}
    return _net(nodes, series, unitRain=ur)


def unit_rain_unusable_chirps() -> dict:
    """CHIRPS averaging 0 mm a year without a reference (issue #500 item
    7a): complete years of 0 mm, rain only in an incomplete last year. c3
    (rule 3, a MAP) and c0 (rule 3, no MAP) run on the catchment's rain on
    every day, never their CHIRPS (engine 1.78.0: c3 raw, c0 × the §2.4b
    factors, both 0 mm on most days); c1, its own gauge with gaps, fills
    them from the catchment's rain, not from its CHIRPS. c0 pins that the
    test doesn't need a MAP (the unit's CHIRPS mean is computed either
    way); the catchment has CHIRPS, so §2.4b factors exist."""
    start = dt.date(2014, 1, 1)
    n = (dt.date(2019, 12, 31) - start).days + 1
    catch: list = _wave(start, n, 0)
    for j in range(300, 330):
        catch[j] = None
    series: dict = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": catch},
        "rain_chirps_mm": {"startDate": start.isoformat(), "values": [round(v * 0.7, 2) for v in _wave(start, n, 1)]},
    }
    zero = [0.0] * n
    zero[n - 5] = None
    for j in range(n - 200, n - 6):
        zero[j] = 5.0 if j % 4 == 0 else 0.0
    own: list = _wave(start, n, 2, 1.1)
    for j in list(range(500, 540)) + list(range(n - 150, n - 120)):
        own[j] = None
    for uid in ("c3", "c0", "c1"):
        series[f"rain_chirps_mm@{uid}"] = {"startDate": start.isoformat(), "values": list(zero)}
    series["rain_catchment_mm@c1"] = {"startDate": start.isoformat(), "values": own}
    src = {"mapSource": "invented"}
    nodes = [
        _node("o", "gauge", None),
        _node("c3", "farm", "o", areaKm2=2, mapMm=600, **src),
        _node("c0", "farm", "o", areaKm2=1),
        _node("c1", "farm", "o", areaKm2=1.5, mapMm=700, **src),
    ]
    return _net(nodes, series, unitRain={"mode": "perUnit"})


def _forecast_doc(reference: bool) -> dict:
    start = dt.date(2014, 1, 1)
    n = (dt.date(2019, 12, 25) - start).days + 1
    gauge = _wave(start, n, 0)
    # A few gauge gaps, filled on rule-2 units from their own CHIRPS: s's at its factors × its MAP ratio.
    for j in (40, 41, 42, 400, 401, 800, 1200, 1201, 1202, 1203):
        gauge[j] = None
    series: dict = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": gauge},
        "rain_chirps_mm": {"startDate": start.isoformat(), "values": [round(v * 0.6, 2) for v in _wave(start, n, 1)]},
        # Ten forecast days over the turn of the year, so two calendar months' factors.
        "rain_forecast_mm": {"startDate": "2019-12-26", "values": [3.0, 0.0, 8.0, 1.5, 0.0, 12.0, 4.0, 0.0, 6.5, 2.0]},
    }
    if reference:
        cell = [None if g is None else round(g * (0.4 if (start + dt.timedelta(days=i)).month in (12, 1) else 0.8), 2) for i, g in enumerate(gauge)]
        series["rain_chirps_cell_mm@r"] = {"startDate": start.isoformat(), "values": cell}
    for k, uid in enumerate(["r", "a", "e"]):
        series[f"rain_chirps_mm@{uid}"] = {"startDate": start.isoformat(), "values": _wave(start, n, k + 2, 0.5 + 0.2 * k)}
    zero = [0.0] * n
    zero[n - 3] = None
    series["rain_chirps_mm@d"] = {"startDate": start.isoformat(), "values": zero}
    # s: a MAP (so a MAP ratio) but a CHIRPS with a gap in every year, so no complete year: no k_unit, no MAP factor.
    gappy = _wave(start, n, 6, 0.6)
    for y in range(6):
        gappy[y * 365 + 100] = None
    series["rain_chirps_mm@s"] = {"startDate": start.isoformat(), "values": gappy}
    src = {"mapSource": "invented"}
    nodes = [
        _node("o", "gauge", None),
        _node("r", "farm", "o", areaKm2=2, mapMm=650, **src),
        _node("a", "farm", "o", areaKm2=3, mapMm=900, **src),
        _node("b", "farm", "o", areaKm2=1, mapMm=400, **src),
        _node("d", "farm", "o", areaKm2=1, mapMm=500, **src),
        _node("e", "farm", "o", areaKm2=1.5),
        _node("s", "farm", "o", areaKm2=1.2, mapMm=750, **src),
    ]
    ur: dict = {"mode": "perUnit", "gaugeMapMm": 600, "gaugeMapSource": "invented"}
    if reference:
        ur["reference"] = {"gauge": "rain_catchment_mm", "unitId": "r"}
    doc = _net(nodes, series, unitRain=ur)
    doc["forecastRainSource"] = "chirps_gefs"
    return doc


def unit_rain_forecast_gefs() -> dict:
    """A CHIRPS-GEFS forecast under a reference gauge (issue #500 item 5,
    ModelInput.forecastRainSource 'chirps_gefs'): ten forecast days over the
    turn of the year. r and a (rule 2, CHIRPS of their own) take the
    forecast × f[month] × k_unit, December's and January's factor each on
    its days, not × their MAP ratio; e (rule 3, no MAP) × f[month] alone;
    s (rule 2, a MAP but no complete CHIRPS year, so no k_unit) × f[month]
    × its MAP ratio, the factors shaping the season and the ratio setting
    the level its history's gauge × ratio reads at (and so on the gauge's
    gap days, which it fills from its CHIRPS × f × the ratio); b (rule 2, no CHIRPS)
    and d (unusable CHIRPS, item 7a) keep × the MAP ratio. The historical
    days are unchanged by the setting."""
    return _forecast_doc(True)


def unit_rain_forecast_gefs_noref() -> dict:
    """The same CHIRPS-GEFS forecast without a reference gauge: "corrected
    like the unit's CHIRPS" read as the unit's rule-3 levelling, whatever it
    is. r and a: × their CHIRPS MAP factor (unit MAP ÷ the mean annual
    CHIRPS); e (no MAP): × the catchment's §2.4b factor for the day's month;
    s (a MAP, no complete CHIRPS year): × the §2.4b factor × its MAP ratio,
    on the forecast and on the gauge's gap days alike;
    b and d: × the MAP ratio as before. A reading of item 5 for units
    without a reference (the issue speaks of f × k_unit only), so a
    disagreement here is a point for the docs to settle, not a defect."""
    return _forecast_doc(False)


def unit_rain_forecast_other() -> dict:
    """The same forecast with `forecastRainSource` 'other' (an uploaded
    forecast, which may already be at gauge level): every unit keeps × its
    MAP ratio (× 1 on e) on the forecast days (issue #500 item 5)."""
    doc = _forecast_doc(True)
    doc["forecastRainSource"] = "other"
    return doc


def _zero_run_gauge(start: dt.date, n: int, k: int, scale: float) -> list:
    """Seasonal rain with a 76-day run of zeros in the wet season
    (2015-12-16 to 2016-02-29), which §2.10a flags (60+ wet-season days)."""
    g = _season(start, n, k, scale)
    for j in range(_idx(start, 2015, 12, 16), _idx(start, 2016, 3, 1)):
        g[j] = 0.0
    g[_idx(start, 2015, 12, 15)] = 4.0
    g[_idx(start, 2016, 3, 1)] = 5.0
    return g


def _run_chirps(start: dt.date, n: int, k: int) -> list:
    """CHIRPS reading 3 mm on the zero run's days (above the 2 mm fill
    threshold, so they are filled), 1 mm on every fifth (at most the
    threshold, so the gauge's 0 stands)."""
    c = [round(v * 0.8, 2) for v in _season(start, n, k)]
    for j in range(_idx(start, 2015, 12, 16), _idx(start, 2016, 3, 1)):
        c[j] = 1.0 if j % 5 == 0 else 3.0
    return c


def unit_rain_gauge_checks() -> dict:
    """A unit's own gauge gets the catchment gauge's checks with the
    catchment's settings (issue #500 item 6), the days they remove falling to
    the next link of rule 1 (its own CHIRPS; raw here: no MAP, bias
    correction 'none'). u's gauge has a flagged 76-day zero run in the wet
    season: days whose CHIRPS reads 3 mm take it, every fifth (1 mm, at most
    the threshold) keeps the gauge's 0. In June 2018 a 60 mm reading after
    five blank days, with CHIRPS 40 mm on four of them and 0 on the day
    before and the reading's days, is an accumulation, spread 15 mm a day over
    the four ('spread' mode). The catchment's CHIRPS is the same series as
    u's, so the probe doesn't depend on which CHIRPS the checks read. The
    catchment gauge itself is clean."""
    start = dt.date(2014, 1, 1)
    n = (dt.date(2019, 12, 31) - start).days + 1
    ch = _run_chirps(start, n, 1)
    own = _zero_run_gauge(start, n, 2, 1.2)
    r = _idx(start, 2018, 6, 10)
    for j in range(r - 5, r):
        own[j] = None
    own[r] = 60.0
    own[r - 6] = 0.0
    for j in range(r - 5, r - 1):
        ch[j] = 40.0
    for j in (r - 1, r, r + 1):
        ch[j] = 0.0
    series: dict = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": _season(start, n, 0)},
        "rain_chirps_mm": {"startDate": start.isoformat(), "values": ch},
        "rain_catchment_mm@u": {"startDate": start.isoformat(), "values": own},
        "rain_chirps_mm@u": {"startDate": start.isoformat(), "values": list(ch)},
    }
    nodes = [_node("o", "gauge", None), _node("u", "farm", "o", areaKm2=2)]
    return _net(nodes, series, unitRain={"mode": "perUnit"}, chirpsBiasCorrection="none")


def unit_rain_gauge_catchment_settings() -> dict:
    """What a unit gauge's checks take from the catchment (engine 1.85.0,
    issue #500 item 6). u1 (its own gauge and CHIRPS): the catchment's
    listed missing period, 2016-03-01 to 2016-03-31, names days of the
    catchment gauge's record, not u1's, so u1 keeps its readings there
    (the catchment's own rain does take CHIRPS on them). u2 has a gauge with
    the flagged wet-season zero run and no CHIRPS of its own: the checks
    compare with the catchment's CHIRPS, so a run day where it reads 1 mm
    (at most the 2 mm threshold) keeps u2's 0, and the rest (3 mm) are set
    aside and fall to the catchment's rain."""
    start = dt.date(2014, 1, 1)
    n = (dt.date(2019, 12, 31) - start).days + 1
    ch = _run_chirps(start, n, 1)
    series: dict = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": _season(start, n, 0)},
        "rain_chirps_mm": {"startDate": start.isoformat(), "values": ch},
        "rain_catchment_mm@u1": {"startDate": start.isoformat(), "values": _season(start, n, 2, 1.3)},
        "rain_chirps_mm@u1": {"startDate": start.isoformat(), "values": _season(start, n, 4, 0.6)},
        "rain_catchment_mm@u2": {"startDate": start.isoformat(), "values": _zero_run_gauge(start, n, 3, 1.1)},
    }
    nodes = [_node("o", "gauge", None), _node("u1", "farm", "o", areaKm2=2), _node("u2", "farm", "o", areaKm2=1)]
    zr = {
        "mode": "missing", "keepDry": [], "accumulationMode": "spread", "keepReadings": [], "addAccumulations": [],
        "missing": [{"start": "2016-03-01", "end": "2016-03-31", "reason": "invented"}],
    }
    return _net(nodes, series, unitRain={"mode": "perUnit"}, chirpsBiasCorrection="none", zeroRainRuns=zr)


def unit_rain_reference_checked() -> dict:
    """The reference fit reads the checked gauge rain (issue #500 item 1c):
    the catchment gauge has the flagged wet-season zero run, which §2.4c sets
    aside (its CHIRPS reads 3 mm), so those days are out of the fit. The cell
    is the gauge × 0.5 elsewhere (factor 2) and reads 3 mm on the run's days:
    read as stored, the run's zeros against 3 mm would pull December's,
    January's and February's factors well below 2; checked, those days are
    out. Every fifth run day, CHIRPS at 1 mm (at most the 2 mm threshold),
    keeps the gauge's 0 and so stays in the fit, 0 against 1 mm. In June
    2018 a 60 mm reading after five blanks is an accumulation, spread 15 mm
    a day over four of them against a cell of 40 mm; the fit leaves the
    window's days out as §2.4b does (engine 1.85.0), so June stays at 2."""
    start = dt.date(2014, 1, 1)
    n = (dt.date(2019, 12, 31) - start).days + 1
    gauge = _zero_run_gauge(start, n, 0, 1.0)
    ch = _run_chirps(start, n, 1)
    run = range(_idx(start, 2015, 12, 16), _idx(start, 2016, 3, 1))
    # The accumulation (engine 1.85.0: its window is out of the fit, as in §2.4b).
    r = _idx(start, 2018, 6, 10)
    for j in range(r - 5, r):
        gauge[j] = None
    gauge[r] = 60.0
    gauge[r - 6] = 0.0
    for j in range(r - 5, r - 1):
        ch[j] = 40.0
    for j in (r - 1, r, r + 1):
        ch[j] = 0.0
    window = range(r - 5, r + 2)
    cell = [ch[i] if (i in run or i in window) else round(g * 0.5, 2) for i, g in enumerate(gauge)]
    series: dict = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": gauge},
        "rain_chirps_mm": {"startDate": start.isoformat(), "values": ch},
        "rain_chirps_cell_mm@r": {"startDate": start.isoformat(), "values": cell},
        "rain_chirps_mm@r": {"startDate": start.isoformat(), "values": _season(start, n, 3, 0.7)},
        "rain_chirps_mm@a": {"startDate": start.isoformat(), "values": _season(start, n, 4, 0.9)},
    }
    src = {"mapSource": "invented"}
    nodes = [_node("o", "gauge", None), _node("r", "farm", "o", areaKm2=2, mapMm=650, **src), _node("a", "farm", "o", areaKm2=3, mapMm=800, **src)]
    return _net(nodes, series, unitRain={"mode": "perUnit", "reference": {"gauge": "rain_catchment_mm", "unitId": "r"}})


def unit_rain_reference_unit_gauge_checked() -> dict:
    """The same with a unit's own gauge as the reference (items 1c and 6):
    unit g's gauge has the flagged zero run (its own CHIRPS reads 3 mm
    there) and the June 2018 accumulation, the catchment gauge is clean. The
    fit leaves the run's filled days and the window out, and g's own chain
    takes its levelled CHIRPS (f × k_unit) on the filled days and the spread
    rain on the window."""
    doc = unit_rain_reference_checked()
    s = doc["series"]
    start = dt.date(2014, 1, 1)
    n = len(s["rain_catchment_mm"]["values"])
    s["rain_catchment_mm@g"] = s["rain_catchment_mm"]
    s["rain_chirps_mm@g"] = {"startDate": start.isoformat(), "values": list(s["rain_chirps_mm"]["values"])}
    s["rain_catchment_mm"] = {"startDate": start.isoformat(), "values": _season(start, n, 6)}
    s["rain_chirps_mm"] = {"startDate": start.isoformat(), "values": [round(v * 0.8, 2) for v in _season(start, n, 7)]}
    doc["model"]["nodes"].append(_node("g", "farm", "o", areaKm2=1.5, mapMm=700, mapSource="invented"))
    doc["settings"]["unitRain"]["reference"] = {"gauge": "rain_catchment_mm@g", "unitId": "r"}
    return doc


def pool_storage_only() -> dict:
    """A pool at the crops' river pump (§2.7j) under a high A-pan with a lake
    factor of 1, on a unit with no dam: it holds up to its capacity with no
    rain and no evaporation (engine 1.86.0, issue #523 B2), so it loses only
    what the pump draws on dry days and refills from the flow left on wet
    ones. Engines 1.65.0–1.85.x took ~200 m³/day of evaporation off it."""
    nodes = [
        _node("o", "gauge", None),
        _node("f", "farm", "o", areaKm2=1, cropWaterSource="river", cropRiverPumpM3Day=2000, cropRiverPoolM3=30000),
    ]
    crops, areas = _crop("f", 80000)
    s = _settings(apanMm=[300] * 12, lakeEvapFactor=1, effectiveRainFraction=0)
    rain = [60.0 if t % 15 == 0 else 0.0 for t in range(90)]
    return {"settings": s, "model": {"nodes": nodes, "crops": crops, "cropAreas": areas, "transfers": []},
            "series": {"rain_catchment_mm": {"startDate": "2020-01-01", "values": rain}}}


# --------------------------------------------------------------------------
# Rainfall stations (issue #553, engine >= 1.91.0, docs/model.md §2.4i).
# --------------------------------------------------------------------------


def _station(name: str, map_mm) -> dict:
    return {"name": name, "mapMm": map_mm, "mapSource": None if map_mm is None else "invented", "lat": None, "lon": None}


def station_units() -> dict:
    """Stations under per-unit rain (§2.4i), twelve years (2006–2017). Station
    A (MAP 600) stands in u1 (its pairing reads u1's CHIRPS), with gaps
    (July 2009, February 2013), an unreliable period (March 2015), a flagged
    wet-season zero run (late 2016), an accumulation after five blank days
    (June 2012) and a no-data code (−9999, January 2011, a gap), so five
    complete years in common (2006–2008, 2010, 2014) and a fitted pairing,
    its July factor 1 (u1's CHIRPS has under 50 mm in July); station B (MAP
    900) has a CHIRPS cell of its own, its May factor clamped to 4, and gaps
    (May 2011, September 2014). The
    units: u1 (MAP 720, ratio 1.2) and u2 (MAP 420, 0.7) share A; u3 on B at
    MAP 9 000 (ratio 10, clamped to 4); u4 on A at MAP 100 (1/6, clamped to
    0.25); u5 on A with scaleToMap false (× 1) and its CHIRPS corrected
    against B; u7 on B with no CHIRPS of its own (its gaps fall to the
    catchment forcing); u8 on A without a MAP (× 1); u6 has no station (the
    §2.4h chain, bit for bit). Every unit's CHIRPS reads a different level,
    so the pairing factors (A's against u1's CHIRPS, B's against its cell)
    show on every gap day."""
    start = dt.date(2006, 1, 1)
    n = (dt.date(2017, 12, 31) - start).days + 1
    a: list = _season(start, n, 0, 1.1)
    for j in list(range(_idx(start, 2013, 2, 1), _idx(start, 2013, 2, 21))) + list(range(_idx(start, 2009, 7, 5), _idx(start, 2009, 7, 15))):
        a[j] = None
    for j in range(_idx(start, 2016, 11, 1), _idx(start, 2017, 2, 15)):
        a[j] = 0.0
    r = _idx(start, 2012, 6, 20)
    for j in range(r - 5, r):
        a[j] = None
    a[r] = 64.0
    # A no-data code on a day u1's CHIRPS rains: a gap, so the corrected CHIRPS fills it.
    neg = _idx(start, 2011, 1, 3)
    a[neg] = -9999.0
    b: list = _season(start, n, 3, 1.6)
    for j in list(range(_idx(start, 2014, 9, 1), _idx(start, 2014, 10, 1))) + list(range(_idx(start, 2011, 5, 3), _idx(start, 2011, 5, 13))):
        b[j] = None
    # u1's CHIRPS, where A's pairing reads, × 0.05 in July (under 50 mm in twelve Julys: factor 1).
    ch_u1 = [round(v * (0.04 if (start + dt.timedelta(days=i)).month == 7 else 0.8), 2) for i, v in enumerate(_season(start, n, 1))]
    # CHIRPS rains on A's accumulation blanks and not on the reading's days, so §2.4d finds the window.
    for j in range(r - 5, r):
        ch_u1[j] = 9.0
    for j in (r - 1, r, r + 1):
        ch_u1[j] = 0.0
    ch_u1[neg] = 14.0
    iso = start.isoformat()
    series: dict = {
        "rain_catchment_mm": {"startDate": iso, "values": _season(start, n, 5)},
        "rain_chirps_mm": {"startDate": iso, "values": [round(v * 0.7, 2) for v in _season(start, n, 6)]},
        "rain_station_mm#A": {"startDate": iso, "values": a},
        "rain_station_mm#B": {"startDate": iso, "values": b},
        # B's cell × 0.25 in May: a factor past 4, clamped.
        "rain_chirps_station_mm#B": {"startDate": iso, "values": [round(v * (0.25 if (start + dt.timedelta(days=i)).month == 5 else 1.3), 2) for i, v in enumerate(_season(start, n, 4))]},
        "rain_chirps_mm@u1": {"startDate": iso, "values": ch_u1},
        "rain_chirps_mm@u2": {"startDate": iso, "values": [round(v * 0.5, 2) for v in _season(start, n, 7)]},
        "rain_chirps_mm@u3": {"startDate": iso, "values": [round(v * 1.4, 2) for v in _season(start, n, 8)]},
        "rain_chirps_mm@u4": {"startDate": iso, "values": [round(v * 0.9, 2) for v in _season(start, n, 9)]},
        "rain_chirps_mm@u5": {"startDate": iso, "values": [round(v * 1.1, 2) for v in _season(start, n, 10)]},
        "rain_chirps_mm@u6": {"startDate": iso, "values": [round(v * 0.6, 2) for v in _season(start, n, 2)]},
        "rain_chirps_mm@u8": {"startDate": iso, "values": [round(v * 0.75, 2) for v in _season(start, n, 11)]},
    }
    src = {"mapSource": "invented"}
    nodes = [
        _node("o", "gauge", None),
        _node("u1", "farm", "o", areaKm2=3, mapMm=720, **src),
        _node("u2", "farm", "u1", areaKm2=2, mapMm=420, **src),
        _node("u3", "farm", "o", areaKm2=1.5, mapMm=9000, **src),
        _node("u4", "farm", "o", areaKm2=1, mapMm=100, **src),
        _node("u5", "farm", "o", areaKm2=2.5, mapMm=1500, **src),
        _node("u6", "farm", "o", areaKm2=1.2, mapMm=650, **src),
        _node("u7", "farm", "o", areaKm2=0.8, mapMm=800, **src),
        _node("u8", "farm", "o", areaKm2=0.6),
    ]
    stations = {
        "A": {"stationId": "A"},
        "B": {"stationId": "B"},
    }
    rs = {
        "units": {
            "u1": stations["A"], "u2": stations["A"], "u3": stations["B"], "u4": stations["A"],
            "u5": {"stationId": "A", "scaleToMap": False, "correctAgainst": "B"}, "u7": stations["B"], "u8": stations["A"],
        },
        "sites": {"A": {"unitId": "u1"}},
        "unreliable": {"A": [["2015-03-01", "2015-03-31"]]},
    }
    # A listed missing period of the catchment gauge's: not A's or B's (§2.4i: neither is the catchment gauge).
    zr = {"missing": [{"start": "2009-05-01", "end": "2009-05-20", "reason": "invented"}]}
    doc = _net(
        nodes, series,
        zeroRainRuns=zr,
        gr4j={"x1": 300, "x2": -0.3, "x3": 80, "x4": 1.8, "warmupDays": 200},
        unitRain={"mode": "perUnit", "gaugeMapMm": 600, "gaugeMapSource": "invented"},
        rainStations=rs,
    )
    doc["stations"] = {"A": _station("A", 600), "B": _station("B", 900)}
    return doc


def station_patch() -> dict:
    """The patching priority (§2.4i, issue #612, engine 1.105.0) on
    station_units' network and records, with a third station C (no MAP,
    every day read): u1 (MAP 720) on A patched from B (MAP 900, ratio 0.8,
    not A's 1.2) then CHIRPS, so A's gaps read B where B reads and u1's
    CHIRPS on B's own gaps; u2 on A with CHIRPS before B, so B fills
    nothing; u4 on A patched from C first, skipped (no MAP under scaling),
    then B; u5 (scaleToMap false) patched from C × 1; u8 on A with an empty
    priority, its gaps to the catchment forcing."""
    doc = station_units()
    n = len(doc["series"]["rain_station_mm#A"]["values"])
    start = dt.date.fromisoformat(doc["series"]["rain_station_mm#A"]["startDate"])
    doc["series"]["rain_station_mm#C"] = {"startDate": start.isoformat(), "values": _season(start, n, 12, 0.9)}
    doc["stations"]["C"] = _station("C", None)
    u = doc["settings"]["rainStations"]["units"]
    b, c, ch = {"source": "station", "stationId": "B"}, {"source": "station", "stationId": "C"}, {"source": "chirps"}
    u["u1"] = {"stationId": "A", "patch": [b, ch]}
    u["u2"] = {"stationId": "A", "patch": [ch, b]}
    u["u4"] = {"stationId": "A", "patch": [c, b, ch]}
    u["u5"] = {**u["u5"], "patch": [c, ch]}
    u["u8"] = {"stationId": "A", "patch": []}
    return doc


def ewr_split_station_units() -> dict:
    """The EWR split by each unit's natural MAR (§2.5b, engine >= 1.94.0) on
    station_units' network: u1 and u2 share station A, u2 drains into u1, so
    u1's requirement adds both shares; the period is the complete water years
    2006/07 … 2016/17 of the twelve calendar years."""
    doc = station_units()
    doc["settings"]["ewrPragmaticM3PerDay"] = [4000, 4000, 5000, 6000, 6000, 5000, 4000, 3000, 2500, 2500, 3000, 3500]
    return doc


def ewr_split_fragmentation() -> dict:
    """The same network on the retired Fragmentation setting (unitRain
    `catchment`): from engine 1.109.0 (issue #658) it runs Per unit, keeping
    the gauge MAP, so every unit makes its own runoff on the stations and the
    shares split the EWR as ewr-split-station-units' do. (Engines 1.105.0 –
    1.108.x ran the catchment's one GR4J run and split its flow by them.)"""
    doc = ewr_split_station_units()
    doc["settings"]["unitRain"] = {**doc["settings"]["unitRain"], "mode": "catchment"}
    return doc


def fragmentation_retired_unset() -> dict:
    """A project that never set unitRain (Fragmentation's default before
    engine 1.109.0, issue #658) with unit records: it runs Per unit with no
    gauge MAP, the default MAP period and no reference, so each unit takes
    its station, else its own gauge, else its own CHIRPS levelled to its MAP,
    else the catchment rain (rule 4), and its runoff is its own."""
    doc = unit_rain_rules()
    del doc["settings"]["unitRain"]
    return doc


def unit_shares_senior_user() -> dict:
    """The senior users' claims on the unit shares (§2.7c, engine >= 1.105.0,
    issue #616): ewr-split-fragmentation's network (Per unit since engine 1.109.0) with a senior user s
    between u1 and the outlet, so u1 and u2 (one station, MAPs 720 and 420,
    areas 3 and 2) carry its demand by their natural MAR shares, not their
    areas."""
    doc = ewr_split_fragmentation()
    nodes = doc["model"]["nodes"]
    next(x for x in nodes if x["id"] == "u1")["downstreamNodeId"] = "s"
    nodes.append(_node("s", "user", "o", userDemandM3Day=[2000, 2000, 2500, 3000, 3000, 2500, 2000, 1500, 1200, 1200, 1500, 1800], userPriority="senior", userReturnPct=0))
    return doc


def ewr_split_short_run() -> dict:
    """The same split on a run of 1 January – 31 August 2010, which holds no
    complete water year: the units' natural MAR over the whole run (§2.5b)."""
    doc = ewr_split_station_units()
    doc["settings"]["simulationStart"] = "2010-01-01"
    doc["settings"]["simulationEnd"] = "2010-08-31"
    return doc


def station_pairing_refused() -> dict:
    """Pairings at the five-year minimum (§2.4i): station C (MAP 500) starts
    on 1 March 2013, so 2014–2017 are its four complete calendar years in
    common with the CHIRPS at it (too short to fit: from engine 1.124.0,
    engine-audit.md RS8, levelled instead); D (MAP 800) from 1 January 2013
    has five (fitted). Unit p on C: C's days × 1.4, its gaps its own CHIRPS
    levelled to C's MAP × 1.4 (its MAP) ÷ the CHIRPS mean annual. Unit q on D
    with its CHIRPS corrected against C: D's days × its ratio, its gaps its
    CHIRPS levelled the same way against C. Unit g on C has no CHIRPS of its
    own: refused, its gaps the catchment forcing. Unit d on D: its gaps (before 2013) D's corrected CHIRPS.
    Station E (MAP 700) is D's record with an accumulation in June 2014:
    four blank days, then 60 mm. Spread, the blanks hold rain in the checked
    record, so 2014 is complete (the window's days count as read, engine
    1.96.0, engine-audit.md RS6): five years, fitted, though the factors
    leave the window out (up to engine 1.95.0 it was refused). Unit e on E:
    its gaps (before 2013) E's corrected CHIRPS.
    station-pairing-as-recorded runs the same with the window run as
    recorded, so E is refused there.
    Station F (MAP 450) has neither a cell nor a site, so no CHIRPS at it:
    refused, though seven complete years (2011–2017) would fit it on the
    catchment's CHIRPS; unit f on it fills its gaps (four days of 2010)
    from the catchment forcing."""
    start = dt.date(2010, 1, 1)
    n = (dt.date(2017, 12, 31) - start).days + 1
    c: list = _season(start, n, 0, 1.2)
    d: list = _season(start, n, 2, 0.9)
    for j in range(_idx(start, 2013, 3, 1)):
        c[j] = None
    for j in range(_idx(start, 2013, 1, 1)):
        d[j] = None
    for j in range(_idx(start, 2015, 8, 1), _idx(start, 2015, 8, 12)):
        c[j] = None
    e: list = list(d)
    r = _idx(start, 2014, 6, 20)
    for j in range(r - 4, r):
        e[j] = None
    e[r] = 60.0
    ch_e = [round(v * 1.2, 2) for v in _season(start, n, 3)]
    for j in range(r - 4, r):
        ch_e[j] = 12.0
    for j in (r - 1, r, r + 1):
        ch_e[j] = 0.0
    iso = start.isoformat()
    series: dict = {
        "rain_catchment_mm": {"startDate": iso, "values": _season(start, n, 5)},
        "rain_chirps_mm": {"startDate": iso, "values": [round(v * 0.7, 2) for v in _season(start, n, 6)]},
        "rain_station_mm#C": {"startDate": iso, "values": c},
        "rain_station_mm#D": {"startDate": iso, "values": d},
        "rain_chirps_station_mm#C": {"startDate": iso, "values": [round(v * 0.6, 2) for v in _season(start, n, 1)]},
        "rain_chirps_station_mm#D": {"startDate": iso, "values": [round(v * 1.2, 2) for v in _season(start, n, 3)]},
        "rain_chirps_mm@p": {"startDate": iso, "values": [round(v * 0.8, 2) for v in _season(start, n, 7)]},
        "rain_chirps_mm@q": {"startDate": iso, "values": [round(v * 0.9, 2) for v in _season(start, n, 8)]},
        "rain_chirps_mm@d": {"startDate": iso, "values": [round(v * 1.1, 2) for v in _season(start, n, 9)]},
        "rain_station_mm#E": {"startDate": iso, "values": e},
        "rain_station_mm#F": {"startDate": iso, "values": [None if j % 97 == 0 and j < 365 else v for j, v in enumerate(_season(start, n, 11))]},
        "rain_chirps_mm@f": {"startDate": iso, "values": [round(v * 0.9, 2) for v in _season(start, n, 12)]},
        "rain_chirps_station_mm#E": {"startDate": iso, "values": ch_e},
        "rain_chirps_mm@e": {"startDate": iso, "values": [round(v * 0.7, 2) for v in _season(start, n, 10)]},
    }
    src = {"mapSource": "invented"}
    nodes = [
        _node("o", "gauge", None),
        _node("p", "farm", "o", areaKm2=2, mapMm=700, **src),
        _node("q", "farm", "o", areaKm2=1, mapMm=600, **src),
        _node("d", "farm", "o", areaKm2=1.5, mapMm=880, **src),
        _node("e", "farm", "o", areaKm2=0.5, mapMm=650, **src),
        _node("f", "farm", "o", areaKm2=0.7, mapMm=500, **src),
        _node("g", "farm", "o", areaKm2=0.4, mapMm=560, **src),
    ]
    rs = {"units": {"p": {"stationId": "C"}, "q": {"stationId": "D", "correctAgainst": "C"}, "d": {"stationId": "D"}, "e": {"stationId": "E"}, "f": {"stationId": "F"}, "g": {"stationId": "C"}}}
    doc = _net(nodes, series, unitRain={"mode": "perUnit", "gaugeMapMm": 640, "gaugeMapSource": "invented"}, rainStations=rs)
    doc["stations"] = {"C": _station("C", 500), "D": _station("D", 800), "E": _station("E", 700), "F": _station("F", 450)}
    return doc


def station_pairing_as_recorded() -> dict:
    """station-pairing-refused with accumulations run as recorded (§2.4d
    "Run as recorded (one day)"): station E's 60 mm stays on its day and
    the window's four blank days stay blank, so the station doesn't supply
    them and 2014 isn't complete (RS6: only a spread total counts as read):
    four years: too short to fit, so e's CHIRPS is levelled to E's MAP × its
    ratio instead (engine 1.124.0) and fills its gaps."""
    doc = station_pairing_refused()
    doc["settings"]["zeroRainRuns"] = {
        "mode": "missing", "keepDry": [], "missing": [], "accumulationMode": "asRecorded", "keepReadings": [], "addAccumulations": [],
    }
    return doc


def station_catchment() -> dict:
    """The catchment's station (§2.4i) with no unitRain set (Fragmentation's
    default before engine 1.109.0; Per unit since, the units on rule 4 reading
    the station's catchment rain): station S (MAP
    560) with gaps and an unreliable fortnight, its pairing on its CHIRPS
    cell; no catchmentMapMm, so the catchment MAP is the farms' area-weighted
    mean (3 × 800 + 1 × 400 + 2 × 650) / 6 = 683.3 and the ratio 1.22. Gap
    days read the catchment CHIRPS (`rain_chirps_mm`) × S's factors, as is;
    a forecast tail past both. The stored catchment gauge is ignored. S is
    the catchment gauge (`isCatchmentGauge`), so the catchment's listed
    missing period (March 2010) is a gap too, and its checks compare with the
    catchment's CHIRPS: a wet-season zero run (November 2015 to January
    2016) where its cell reads 0 too is set aside wherever the catchment
    CHIRPS reads over 2 mm. S has four complete years in common with its
    cell (2009, 2011, 2013, 2017: the gaps, the missing period, the
    unreliable fortnight and the zero run make the others incomplete), so
    its pairing is refused: gap days fall to the forecast, else dry."""
    start = dt.date(2009, 1, 1)
    n = (dt.date(2017, 12, 31) - start).days + 1
    st: list = _season(start, n, 0, 1.3)
    for j in range(_idx(start, 2012, 1, 10), _idx(start, 2012, 2, 10)):
        st[j] = None
    for j in range(_idx(start, 2016, 12, 1), _idx(start, 2016, 12, 6)):
        st[j] = None
    # A wet-season zero run (§2.4c flags it). S's cell reads 0 there too, the catchment CHIRPS rains: as the
    # catchment gauge, S is checked against the catchment CHIRPS, so its days are set aside, not kept dry.
    z0, z1 = _idx(start, 2015, 11, 1), _idx(start, 2016, 1, 31)
    for j in range(z0, z1):
        st[j] = 0.0
    cell = [round(v * 0.9, 2) for v in _season(start, n, 1)]
    ch = [round(v * 0.7, 2) for v in _season(start, n, 6)]
    for j in range(z0, z1):
        cell[j] = 0.0
        ch[j] = max(ch[j], 3.0) if j % 2 else ch[j]
    iso = start.isoformat()
    series: dict = {
        "rain_catchment_mm": {"startDate": iso, "values": [v * 3 for v in _season(start, n, 5)]},
        "rain_chirps_mm": {"startDate": iso, "values": ch},
        "rain_station_mm#S": {"startDate": iso, "values": st},
        "rain_chirps_station_mm#S": {"startDate": iso, "values": cell},
        "rain_forecast_mm": {"startDate": "2018-01-01", "values": [3.0, 0.0, 8.0, 1.5, 0.0, 12.0]},
    }
    src = {"mapSource": "invented"}
    nodes = [
        _node("o", "gauge", None),
        _node("f1", "farm", "o", areaKm2=3, mapMm=800, **src),
        _node("f2", "farm", "f1", areaKm2=1, mapMm=400, **src),
        _node("f3", "farm", "o", areaKm2=2, mapMm=650, **src),
    ]
    rs = {"catchment": {"stationId": "S"}, "unreliable": {"S": [["2014-02-01", "2014-02-14"]]}}
    # S is the catchment gauge, so the catchment's listed missing period blanks its days (§2.4i).
    zr = {"missing": [{"start": "2010-03-01", "end": "2010-03-25", "reason": "invented"}]}
    doc = _net(nodes, series, rainStations=rs, zeroRainRuns=zr)
    doc["stations"] = {"S": {**_station("S", 560), "isCatchmentGauge": True}}
    return doc


def station_catchment_map() -> dict:
    """The catchment's station with a catchment MAP entered (§2.4i): 3 000 mm
    over station T's 600 (ratio 5, clamped to 4), T's pairing on the CHIRPS
    of unit t1, where it stands; under per-unit rain, so t1 (on station V,
    whose pairing is refused, three years in common) takes the catchment
    forcing on V's gaps, and t2 (no station) the §2.4h chain on the
    catchment's rain. One farm has no MAP, which the entered MAP makes moot."""
    start = dt.date(2011, 1, 1)
    n = (dt.date(2017, 12, 31) - start).days + 1
    t: list = _season(start, n, 0)
    for j in range(_idx(start, 2013, 5, 1), _idx(start, 2013, 6, 15)):
        t[j] = None
    v: list = _season(start, n, 2, 1.4)
    for j in range(_idx(start, 2015, 1, 1)):
        v[j] = None
    for j in range(_idx(start, 2016, 3, 1), _idx(start, 2016, 3, 20)):
        v[j] = None
    iso = start.isoformat()
    series: dict = {
        "rain_catchment_mm": {"startDate": iso, "values": _season(start, n, 5)},
        "rain_chirps_mm": {"startDate": iso, "values": [round(x * 0.7, 2) for x in _season(start, n, 6)]},
        "rain_station_mm#T": {"startDate": iso, "values": t},
        "rain_station_mm#V": {"startDate": iso, "values": v},
        "rain_chirps_mm@t1": {"startDate": iso, "values": [round(x * 1.2, 2) for x in _season(start, n, 1)]},
        "rain_chirps_station_mm#V": {"startDate": iso, "values": [round(x * 0.8, 2) for x in _season(start, n, 3)]},
    }
    src = {"mapSource": "invented"}
    nodes = [
        _node("o", "gauge", None),
        _node("t1", "farm", "o", areaKm2=3, mapMm=900, **src),
        _node("t2", "farm", "o", areaKm2=2, mapMm=500, **src),
        _node("t3", "farm", "t2", areaKm2=1),
    ]
    rs = {
        "catchment": {"stationId": "T"}, "catchmentMapMm": 3000, "catchmentMapSource": "invented",
        "units": {"t1": {"stationId": "V"}}, "sites": {"T": {"unitId": "t1"}},
    }
    doc = _net(nodes, series, unitRain={"mode": "perUnit", "gaugeMapMm": 600, "gaugeMapSource": "invented"}, rainStations=rs)
    doc["stations"] = {"T": _station("T", 600), "V": _station("V", 750)}
    return doc


def station_catchment_reference() -> dict:
    """A §2.4h reference gauge on the catchment rain while the catchment
    runs on its station (§2.4i): every reader of the catchment rain sees
    station S × r (r = 900 ÷ 600 = 1.5) and "the stored rain_catchment_mm is
    not read", so the reference factors are fitted on S × 1.5 against unit
    r's CHIRPS cell. The stored gauge has another season (× 2 November to
    April, × 0.5 the rest), so fitting on it gives other factors: unit a0
    (no MAP: its CHIRPS × f alone) and a1 (MAP 700: f × k_unit, where only
    the factors' shape shows) both see the difference. Engine 1.91.0 first
    fitted on the stored gauge; fixed in the engine (86b2b80dc). S has an
    accumulation (January 2015) whose window the fit leaves out, as the
    pairing does."""
    start = dt.date(2010, 1, 1)
    n = (dt.date(2017, 12, 31) - start).days + 1
    stn: list = _season(start, n, 0, 1.2)
    for j in range(_idx(start, 2013, 3, 1), _idx(start, 2013, 3, 20)):
        stn[j] = None
    # An accumulation in S (January 2015, five blanks then 70 mm), which the reference fit leaves out.
    acc = _idx(start, 2015, 1, 20)
    for j in range(acc - 5, acc):
        stn[j] = None
    stn[acc] = 70.0
    stored = [None if v is None else round(v * (2.5 if (start + dt.timedelta(days=i)).month in WET else 0.4), 1) for i, v in enumerate(_season(start, n, 3))]
    iso = start.isoformat()
    series: dict = {
        "rain_catchment_mm": {"startDate": iso, "values": stored},
        "rain_chirps_mm": {"startDate": iso, "values": [round(v * 0.7, 2) for v in _season(start, n, 6)]},
        "rain_station_mm#S": {"startDate": iso, "values": stn},
        "rain_chirps_station_mm#S": {"startDate": iso, "values": [9.0 if acc - 5 <= i < acc else (0.0 if acc - 1 <= i <= acc + 1 else round(v * 0.9, 2)) for i, v in enumerate(_season(start, n, 1))]},
        "rain_chirps_cell_mm@r": {"startDate": iso, "values": [round(v * 0.8, 2) for v in _season(start, n, 2)]},
        "rain_chirps_mm@a0": {"startDate": iso, "values": [round(v * 0.6, 2) for v in _season(start, n, 4)]},
        "rain_chirps_mm@a1": {"startDate": iso, "values": [round(v * 1.1, 2) for v in _season(start, n, 5)]},
    }
    src = {"mapSource": "invented"}
    nodes = [
        _node("o", "gauge", None),
        _node("r", "farm", "o", areaKm2=2, mapMm=650, **src),
        _node("a0", "farm", "o", areaKm2=3),
        _node("a1", "farm", "o", areaKm2=1.5, mapMm=700, **src),
    ]
    rs = {"catchment": {"stationId": "S"}, "catchmentMapMm": 900, "catchmentMapSource": "invented"}
    doc = _net(nodes, series, unitRain={"mode": "perUnit", "reference": {"gauge": "rain_catchment_mm", "unitId": "r"}}, rainStations=rs)
    doc["stations"] = {"S": _station("S", 600)}
    return doc


def station_catchment_window() -> dict:
    """The run window under the catchment's station (§2.4i: it "follows the
    station's record in the gauge's place"): the first and last day the
    catchment rain has a value. Station Q's record runs 2015-01-01 to
    2016-12-31, blank for its first ten days and unreliable for its last
    fifteen, and has no CHIRPS at it (refused), so the catchment CHIRPS
    (mid-2014 to mid-2017) corrects nothing and the window is Q's checked
    days, 2015-01-11 to 2016-12-16, not the stored record's span or the
    CHIRPS's. Random seeds 4, 5 and 12 first showed it."""
    start = dt.date(2014, 6, 1)
    n = (dt.date(2017, 6, 30) - start).days + 1
    q0 = _idx(start, 2015, 1, 1)
    qn = (dt.date(2016, 12, 31) - dt.date(2015, 1, 1)).days + 1
    q: list = _season(dt.date(2015, 1, 1), qn, 0, 1.1)
    for j in range(10):
        q[j] = None
    series: dict = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": _season(start, n, 5)},
        "rain_chirps_mm": {"startDate": start.isoformat(), "values": [round(v * 0.7, 2) for v in _season(start, n, 6)]},
        "rain_station_mm#Q": {"startDate": (start + dt.timedelta(days=q0)).isoformat(), "values": q},
    }
    src = {"mapSource": "invented"}
    nodes = [_node("o", "gauge", None), _node("g1", "farm", "o", areaKm2=2, mapMm=500, **src), _node("g2", "farm", "o", areaKm2=1, mapMm=800, **src)]
    rs = {"catchment": {"stationId": "Q"}, "unreliable": {"Q": [["2016-12-17", "2016-12-31"]]}}
    doc = _net(nodes, series, rainStations=rs)
    doc["stations"] = {"Q": _station("Q", 550)}
    return doc


def station_catchment_rule2(station_map=600) -> dict:
    """§2.4h rule 2 under the catchment's station (§2.4i "Rule 2's MAP
    ratio"): the catchment rain is station S × r, r = 900 ÷ 600 = 1.5, at
    the level S's MAP × r = 900 mm, so a rule-2 unit divides its MAP by 900,
    not by `gaugeMapMm` (450, which still switches rule 2 on). b1 (MAP 720:
    ratio 0.8, not 1.6) has nothing of its own; b2 (MAP 1 080: 1.2) has
    CHIRPS, which fills S's gaps (its §2.4b factors are off under the
    station, so raw × the ratio); both take the forecast tail × their ratio.
    b3 has no MAP (rule 4)."""
    start = dt.date(2011, 1, 1)
    n = (dt.date(2016, 12, 31) - start).days + 1
    stn: list = _season(start, n, 0, 1.2)
    for j in range(_idx(start, 2013, 3, 1), _idx(start, 2013, 3, 25)):
        stn[j] = None
    iso = start.isoformat()
    series: dict = {
        "rain_catchment_mm": {"startDate": iso, "values": _season(start, n, 3, 2.0)},
        "rain_chirps_mm": {"startDate": iso, "values": [round(v * 0.7, 2) for v in _season(start, n, 6)]},
        "rain_station_mm#S": {"startDate": iso, "values": stn},
        "rain_chirps_mm@b2": {"startDate": iso, "values": [round(v * 0.9, 2) for v in _season(start, n, 4)]},
        "rain_forecast_mm": {"startDate": "2017-01-01", "values": [3.0, 0.0, 8.0, 1.5, 0.0, 12.0]},
    }
    src = {"mapSource": "invented"}
    nodes = [
        _node("o", "gauge", None),
        _node("b1", "farm", "o", areaKm2=2, mapMm=720, **src),
        _node("b2", "farm", "o", areaKm2=1.5, mapMm=1080, **src),
        _node("b3", "farm", "o", areaKm2=1),
    ]
    rs = {"catchment": {"stationId": "S"}, "catchmentMapMm": 900, "catchmentMapSource": "invented"}
    doc = _net(nodes, series, unitRain={"mode": "perUnit", "gaugeMapMm": 450, "gaugeMapSource": "invented"}, rainStations=rs)
    doc["stations"] = {"S": _station("S", station_map)}
    return doc


def station_catchment_rule2_no_map() -> dict:
    """The same with no MAP on station S (§2.4i): the catchment rain's level
    is unknown, so rule 2 doesn't apply (b1 takes the catchment forcing, b2
    its CHIRPS), though `gaugeMapMm` is set; the catchment's own ratio is 1."""
    return station_catchment_rule2(None)


def daily_et0_monthly_pe(pe_kind: str = "monthly", zero_row: bool = False) -> dict:
    """A daily reference ET record under a monthly PE row (§2.4a, engine ≥
    1.104.0, issue #604 R5-E): on the days it has a value ≥ 0 GR4J's PE is the
    value as it stands; a missing day and a negative one fall back to the row's
    share of the month; the record ends before the run, so its last days are
    the row's. `pe_kind` "pan": the record is never read. `zero_row`: the row
    is 0, and the record alone gives GR4J evaporation (no GR4J_NO_PET)."""
    rain = [0.0, 12.0, 3.0, 0.0, 25.0, 0.0, 0.0, 8.0] * 8
    et0 = [5.0, 4.5, None, 6.25, -1.0, 3.0] * 8
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=5)]
    series = {
        "rain_catchment_mm": {"startDate": "2020-01-01", "values": rain},
        "evap_et0_mm": {"startDate": "2020-01-03", "values": et0},
    }
    row = [0] * 12 if zero_row else [150, 140, 120, 90, 60, 45, 40, 55, 80, 110, 130, 150]
    pe = {"kind": "monthly", "mm": row, "source": "invented climatology"} if pe_kind == "monthly" else {"kind": "pan"}
    s = _settings(pe=pe, gr4j={"x1": 200, "x2": 0, "x3": 60, "x4": 1.5, "warmupDays": 30})
    return {"settings": s, "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}


def apan_daily(pe_kind: str = "pan", monthly_zero: bool = False, coeff_gap: bool = False, outside_run: bool = False) -> dict:
    """A daily A-pan record (§2.3a, engine >= 0.38.0) on a cropped farm with a
    dam: on the days it has a value >= 0 the crops' gross demand is
    area × crop factor × the day's A-pan, the dam's evaporation depth the lake
    factor × it and GR4J's PE (under pan coefficient × A-pan) the pan
    coefficient × it; a blank day, a negative one and the days before and
    after the record read the month's mean spread over the month. `pe_kind`
    "monthly": GR4J runs on the PE row and never reads the record, the crops
    and the dam still do. `monthly_zero`: the monthly means are all 0, so the
    record is the only A-pan and the run isn't GR4J_NO_PET. `coeff_gap`: on
    top of that the pan coefficient is 0 in January and February (calendar),
    the only months the record has a value above 0 in, so GR4J's PE is 0 on
    every day; the run still runs, since "no evaporation, no run" counts a run
    day's value above 0 with a pan coefficient above 0 in any month (§2.3a,
    verify/README.md § Findings). `outside_run`: the record's values above 0
    all fall before the run, so it is GR4J_NO_PET."""
    start = dt.date(2019, 12, 1)
    n = 120
    rain = [0.0, 14.0, 0.0, 2.0, 0.0, 0.0, 30.0, 0.0, 5.0, 0.0, 0.0, 0.0] * 10
    # The record runs from 10 December to 15 March: a blank stretch, a negative day and a 0 inside it.
    rec = [round(3 + (k % 7) * 1.25, 2) for k in range(96)]
    for k in range(20, 26):
        rec[k] = None
    rec[40] = -1
    rec[41] = 0.0
    if coeff_gap:
        # Above 0 only in January and February.
        rec = [v if dt.date(2019, 12, 10) + dt.timedelta(days=k) < dt.date(2020, 3, 1) and dt.date(2019, 12, 10) + dt.timedelta(days=k) >= dt.date(2020, 1, 1) else 0.0 for k, v in enumerate(rec)]
    nodes = [
        _node("o", "gauge", None),
        _node("f", "farm", "o", areaKm2=4, damCapacityM3=60000, damInitialPct=0.6, pctRunoffToDam=0.5,
              damAreaFullM2=20000, damAreaExponent=0.8),
    ]
    crops, areas = _crop("f", 80000)
    crops[0]["cropFactor"] = [0.6, 0.7, 0.8, 0.9, 1.0, 1.1, 0.9, 0.8, 0.7, 0.6, 0.5, 0.5]
    apan = [0] * 12 if monthly_zero else [150, 180, 220, 230, 190, 160, 110, 70, 50, 55, 80, 110]
    pc = [0.7] * 12
    if coeff_gap:
        pc[3] = pc[4] = 0.0  # water-year months 3, 4: January, February
    pe = {"kind": "monthly", "mm": [120, 140, 170, 175, 150, 120, 80, 50, 35, 40, 60, 90], "source": "invented"} if pe_kind == "monthly" else {"kind": "pan"}
    s = _settings(apanMm=apan, panCoefficient=pc, pe=pe, lakeEvapFactor=0.8, effectiveRainFraction=0.6,
                  gr4j={"x1": 250, "x2": 0, "x3": 70, "x4": 1.6, "warmupDays": 40})
    series = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": rain[:n]},
        "evap_apan_mm": {"startDate": "2019-12-10", "values": rec},
    }
    if outside_run:
        series["evap_apan_mm"] = {"startDate": "2019-10-01", "values": [4.0] * 60 + [0.0, None, -1.0] * 30}
    return {"settings": s, "model": {"nodes": nodes, "crops": crops, "cropAreas": areas, "transfers": []}, "series": series}


def demand_parts_and_windows(dff: str | None = None) -> dict:
    """Demand factors by part and dated demand factors (§2.3 item 4a, engine
    >= 1.45.0 and 1.82.0; scenarios.md § Demand scaling) on a farm with crops,
    a domestic object with people (so the basic-needs floor holds it) and a
    livestock object, and a senior user below it: the crops × 0.7 by part and
    the domestic objects × 0.3 on top of the unit's 0.9; a whole-demand window
    × 1.3 over February 2020, a domestic-only window × 0.5 from 20 February
    (open-ended), a livestock window × 0 over the first ten days of March with
    its months-only shape (1 outside March), a crops window wholly before the
    run, and on the user a window × 0.6 to 15 February (open start). `dff`:
    settings.demandFactorFrom, before which every factor, the windows' too,
    is 1."""
    start = "2020-01-01"
    n = 100
    rain = [0.0, 0.0, 6.0, 0.0, 0.0, 0.0, 18.0, 0.0, 0.0, 1.0] * 10
    one = [1] * 12
    nodes = [
        _node("o", "gauge", None),
        _node("s", "user", "o", userDemandM3Day=[800] * 12, userPriority="senior", userReturnPct=0,
              demandFactorWindows=[{"to": "2020-02-15", "factor": [0.6] * 12}]),
        _node("f", "farm", "s", areaKm2=3, damCapacityM3=80000, damInitialPct=0.7, pctUpstreamToDam=1, pctRunoffToDam=1,
              demandFactor=[0.9] * 12,
              partDemandFactor={"crops": [0.7] * 12, "domestic": [0.3] * 12},
              demandFactorWindows=[
                  {"from": "2020-02-01", "to": "2020-02-29", "factor": [1.3] * 12},
                  {"from": "2020-02-20", "factor": [0.5] * 12, "part": "domestic"},
                  {"from": "2020-03-01", "to": "2020-03-10", "factor": one[:5] + [0] + one[6:], "part": "livestock"},
                  {"from": "2019-01-01", "to": "2019-06-30", "factor": [0.1] * 12, "part": "crops"},
              ]),
    ]
    crops, areas = _crop("f", 60000)
    objs = [
        {"id": "d", "nodeId": "f", "name": "houses", "category": "domestic", "sizing": "perUnit", "monthlyM3Day": None,
         "count": 400, "litresPerUnitDay": 120, "lossPct": 0.1, "monthlyFactor": None, "population": None,
         "returnPct": 0.2, "priority": "first", "destination": "internal", "enabled": True, "note": ""},
        {"id": "l", "nodeId": "f", "name": "cattle", "category": "livestock", "sizing": "monthly",
         "monthlyM3Day": [30] * 12, "count": None, "litresPerUnitDay": None, "lossPct": 0, "monthlyFactor": None,
         "returnPct": 0, "priority": "shared", "destination": "internal", "enabled": True, "note": ""},
    ]
    s = _settings(effectiveRainFraction=0.5)
    if dff:
        s["demandFactorFrom"] = dff
    return {"settings": s, "model": {"nodes": nodes, "crops": crops, "cropAreas": areas, "transfers": [], "demandObjects": objs},
            "series": {"rain_catchment_mm": {"startDate": start, "values": rain[:n]}}}


def land_cover(n: int = 38, baseflow: bool = False, ewr: bool = False, tail: bool = False) -> dict:
    """Land cover (§2.5a) on two units under Per unit: unit a's patch (its own
    reductions, 1/6 of the unit) and unit b's two (one class default) whose
    condensed areas, 5.5 km², are more than b's 4 km², so they are scaled
    together to the unit (by condensed area: their areas alone add up to 6
    km²) ; a patch on the gauge and one on a farm without area are skipped,
    and the patches are listed out of id order. n = 38 days puts the low-flow
    threshold's Q75 between two ranks (linear: index 0.25 × 37 = 9.25 of the
    sorted natural flow). `baseflow`: a base-flow loss on b, taken after the
    reduction (§2.6b: MIN(loss, I) on the runoff less land cover). `ewr`: an
    EWR at the outlet short most days, so the attribution reads the runoff
    after land cover. `tail`: 20 days of heavy forecast rain after the record,
    which the threshold's Q75 leaves out (it reads the historical days, §2.4f)."""
    start = dt.date(2020, 1, 1)
    rain = _wave(start, n, 3, 1.0)
    b_kw = {"baseflowLossM3Day": 900.0} if baseflow else {}
    nodes = [
        _node("o", "gauge", None),
        _node("a", "farm", "o", areaKm2=6, damCapacityM3=20000, damInitialPct=0.5, pctRunoffToDam=0.4),
        _node("b", "farm", "o", areaKm2=4, **b_kw),
        _node("z", "farm", "o", areaKm2=0),
    ]
    crops, areas = _crop("a", 50000)
    lc = [
        {"id": "p3", "nodeId": "b", "coverClass": "pine", "areaKm2": 1, "densityPct": 0.5, "factors": None},
        {"id": "p1", "nodeId": "a", "coverClass": "other", "areaKm2": 2, "densityPct": 0.5, "factors": {"mar": 0.2, "lowFlow": 0.8}},
        {"id": "p2", "nodeId": "b", "coverClass": "other", "areaKm2": 5, "densityPct": 1.0, "factors": {"mar": 0.3, "lowFlow": 0.6}},
        {"id": "p4", "nodeId": "o", "coverClass": "eucalyptus", "areaKm2": 1, "densityPct": 1.0, "factors": None},
        {"id": "p5", "nodeId": "z", "coverClass": "eucalyptus", "areaKm2": 1, "densityPct": 1.0, "factors": None},
    ]
    s = _settings(gr4j={"x1": 150, "x2": 0, "x3": 40, "x4": 1.3, "warmupDays": 0})
    if ewr:
        s["ewrPragmaticM3PerDay"] = [6000] * 12
    series = {"rain_catchment_mm": {"startDate": start.isoformat(), "values": rain}}
    if tail:
        series["rain_forecast_mm"] = {"startDate": (start + dt.timedelta(days=n)).isoformat(), "values": [30.0, 45.0, 20.0, 60.0] * 5}
    return {"settings": s, "model": {"nodes": nodes, "crops": crops, "cropAreas": areas, "transfers": [], "landCover": lc},
            "series": series}


def development(kind: str) -> dict:
    """Development that changes during a run (§2.7g, engine >= 1.30.0), on a
    year of invented rain from 1 October 2019. `sediment`: a 30 000 m³ dam
    surveyed on 1 April 2020 losing 0.15 a year, so it starts larger than
    entered and ends smaller, spilling what it no longer holds (at its
    full-supply area while it starts a day above the day's capacity); its
    dead storage, its trigger and stop levels and a dam rule's reserve scale
    with it; a survey curve on a second dam has its volumes × k. `curve-none`:
    the same with the full-supply area unknown (the estimate from the entered
    capacity, which doesn't scale). `in-service`: a dam in service from
    1 February 2020 with a primary and an emergency dam-target borehole and a
    pass-inflow release: before it, what is routed to it spills, nothing
    is released and the boreholes pump direct, the emergency one while the
    empty dam is below its level; `in-service-emergency`: direct boreholes
    with no dam to irrigate from before that date, a supplemental one and
    two emergency ones sorting before it by id, so the supplemental one
    pumps first and the emergency one at 0 % never; `in-service-trigger`:
    a trigger rule on it, river first until then; `in-service-trigger-zero`:
    the same at a 0 % trigger, which never switches to the river. `filled-run-of-river`: a run-of-river unit whose dam fills
    with sediment, still river first once it has no capacity. `abstraction`: a farm taking water from 1 March 2020 (its
    soil-water store running before), a domestic object on it with a floor,
    and a senior user from 1 January 2020, whose claim passes the farm above
    only from then; under a full allocation the farm asks for the year's
    volume over its days from 1 March. `abstraction-gap-year`: a full
    allocation from 1 October 2019 on a run from 1 September 2019, so the
    month before is a year wholly before the date with nothing in force. `rate-no-survey`: a sediment rate
    without a survey date, which runs as the entered dam."""
    start = dt.date(2019, 10, 1)
    n = 366
    rain = _wave(start, n, 4, 1.4)
    crops, areas = _crop("f", 90000)
    crops[0]["cropFactor"] = [0.5, 0.7, 0.9, 1.0, 1.0, 0.9, 0.6, 0.4, 0.3, 0.3, 0.4, 0.5]
    curve = [
        {"levelM": 0, "areaM2": 0, "volumeM3": 0},
        {"levelM": 1, "areaM2": 4000, "volumeM3": 2000},
        {"levelM": 3, "areaM2": 9000, "volumeM3": 15000},
        {"levelM": 5, "areaM2": 12000, "volumeM3": 40000},
    ]
    f_kw: dict = dict(areaKm2=5, damCapacityM3=30000, damInitialPct=0.9, damMinPct=0.1, pctRunoffToDam=0.8,
                      damAreaFullM2=9000, damAreaExponent=0.8, damSeepagePerDay=0.001)
    g_kw: dict = dict(areaKm2=3, damCapacityM3=40000, damInitialPct=0.5, pctRunoffToDam=1, damCurve=curve)
    nodes_extra: list = []
    alloc: list = []
    s = _settings(apanMm=[150, 180, 220, 230, 190, 160, 110, 70, 50, 55, 80, 110], lakeEvapFactor=0.8,
                  effectiveRainFraction=0.6, effectiveRainStoreMm=30,
                  gr4j={"x1": 250, "x2": 0, "x3": 70, "x4": 1.6, "warmupDays": 120})
    transfers: list = []
    objs: list = []
    if kind in ("sediment", "curve-none"):
        f_kw.update(damSurveyDate="2020-04-01", damSedimentPctPerYear=0.15, supplyRule="trigger",
                    supplyTriggerPct=0.4, supplyStopPct=0.7, pumpCapacityM3Day=400)
        if kind == "curve-none":
            f_kw["damAreaFullM2"] = None
        g_kw.update(damSurveyDate="2019-12-01", damSedimentPctPerYear=0.2)
        transfers = [_rule("t", "g", "f", 600, 0.3)]
    elif kind == "in-service":
        f_kw.update(damInServiceFrom="2020-02-01", damInitialPct=0.5, damReleaseRule="passInflow", damReleaseM3Day=[300] * 12)
        s["boreholes"] = None
    elif kind == "in-service-trigger":
        # A trigger rule before the dam exists runs river first (as on a unit without a dam), its pump capped.
        f_kw.update(damInServiceFrom="2020-02-01", supplyRule="trigger", supplyTriggerPct=0.4, supplyStopPct=0.7,
                    pumpCapacityM3Day=250, pctRunoffToDam=0.3)
    elif kind == "in-service-trigger-zero":
        # A 0 trigger reads the absent dam's level, 0, as not below it: the pump stays on the dam (random seed 88).
        f_kw.update(damInServiceFrom="2020-02-01", supplyRule="trigger", supplyTriggerPct=0.0, supplyStopPct=0.7,
                    pumpCapacityM3Day=250, pctRunoffToDam=0.3)
    elif kind == "in-service-emergency":
        # Nothing routed to the dam, so the boreholes cover the demand; before the dam exists the supplemental unit
        # pumps first and the emergency ones after it, the one at a 0 level never (random seed 50).
        f_kw.update(damInServiceFrom="2020-02-01", damInitialPct=0.5, pctRunoffToDam=0, streamDepletionLagDays=0)
    elif kind == "filled-run-of-river":
        # A run-of-river unit whose small dam fills with sediment in the run: still river first once it has no capacity.
        f_kw.update(damSurveyDate="2019-07-01", damSedimentPctPerYear=0.2, supplyRule="runOfRiver", damCapacityM3=3000,
                    pumpCapacityM3Day=300)
    elif kind == "abstraction-gap-year":
        # The run starts on 1 September 2019, so water year 2019 is a month wholly before abstractionFrom with no
        # licence in force (it starts on 1 October): factor 0 and a row of 0 m³, not the modelled demand.
        f_kw.update(abstractionFrom="2020-03-01")
        s["allocationMode"] = "fullAllocation"
        alloc = [{"id": "a", "nodeId": "f", "waterSource": "surface", "volumeM3PerYear": 25000, "storageM3": None,
                  "validFrom": "2019-10-01", "validTo": None, "months": [], "maxRateM3s": None}]
        start = dt.date(2019, 9, 1)
        rain = _wave(start, n, 4, 1.4)
    elif kind == "abstraction":
        f_kw.update(abstractionFrom="2020-03-01")
        nodes_extra = [_node("u", "user", "o", userDemandM3Day=[900] * 12, userPriority="senior", userReturnPct=0,
                             abstractionFrom="2020-01-01")]
        objs = [{"id": "d", "nodeId": "f", "name": "houses", "category": "domestic", "sizing": "perUnit", "monthlyM3Day": None,
                 "count": 300, "litresPerUnitDay": 150, "lossPct": 0, "monthlyFactor": None, "population": None,
                 "returnPct": 0, "priority": "first", "destination": "internal", "enabled": True, "note": ""}]
        f_kw["demandFactor"] = [0.5] * 12
        s["allocationMode"] = "fullAllocation"
        alloc = [{"id": "a", "nodeId": "f", "waterSource": "surface", "volumeM3PerYear": 25000, "storageM3": None,
                  "validFrom": None, "validTo": None, "months": [], "maxRateM3s": None}]
    elif kind == "rate-no-survey":
        f_kw.update(damSedimentPctPerYear=0.2)
    down = "u" if nodes_extra else "o"
    nodes = [_node("o", "gauge", None), *nodes_extra, _node("f", "farm", down, **f_kw), _node("g", "farm", "f", **g_kw)]
    boreholes = []
    if kind == "in-service":
        boreholes = [
            {"id": "b1", "nodeId": "f", "capacityM3Day": 150, "annualCapM3": None, "mode": "primary", "target": "dam", "depletionFactor": 0},
            {"id": "b2", "nodeId": "f", "capacityM3Day": 200, "annualCapM3": None, "mode": "emergency", "emergencyBelowPct": 0.5,
             "target": "dam", "depletionFactor": 0},
        ]
        s.pop("boreholes")
    elif kind == "in-service-emergency":
        boreholes = [
            {"id": "b0", "nodeId": "f", "capacityM3Day": 100, "annualCapM3": None, "mode": "emergency", "emergencyBelowPct": 0,
             "target": "direct", "depletionFactor": 0.5},
            {"id": "b1", "nodeId": "f", "capacityM3Day": 300, "annualCapM3": None, "mode": "emergency", "emergencyBelowPct": 0.5,
             "target": "direct", "depletionFactor": 0.9},
            {"id": "b2", "nodeId": "f", "capacityM3Day": 40, "annualCapM3": None, "mode": "supplemental", "target": "direct",
             "depletionFactor": 0.1},
        ]
    m = {"nodes": nodes, "crops": crops, "cropAreas": areas, "transfers": transfers, "demandObjects": objs,
         "boreholes": boreholes, "allocations": alloc}
    return {"settings": s, "model": m, "series": {"rain_catchment_mm": {"startDate": start.isoformat(), "values": rain}}}


def drought(kind: str) -> dict:
    """Drought restrictions (§2.7i, engine >= 1.54.0) on a year of invented
    rain from 1 October 2019: two farms with dams low enough to reach both
    levels, a domestic object with a basic-needs floor and crops on the lower
    one, a Priority user below them with a fixed restriction %, and a
    surface allocation cap on the lower farm. Pins what the docs left open
    (settled from runModel's outputs, written into §2.7i): a unit's
    `crop_requirement` and `object_demand@` stay the unrestricted demand's, as
    `demand` and `deficit` do, and the allocation summary's `limitBound`
    counts a day on the unrestricted demand's shortfall; and that a project's
    own rule carrying an `ewrTrigger` runs without it. `first-review`: the
    latest date before the first day is a review (15 September), so the first
    day is decided from the starting storage; `first-lift`: a lift (20
    September) falls after that review, so the run starts unrestricted;
    `filling`: the upper dam (no crops) comes into service on 10 October 2019
    and fills past the slowly filling lower one, reviewed every few days,
    each review read both ways (total basis); `own`: the same under `own`,
    each unit its own dam, the lower one starting exactly at a level's
    belowPct (not below it); `dams`: the `dams` basis reading the upper dam
    alone, cutting it only (a user and a gauge in its lists left out);
    `rule-dams-empty`, `rule-dams-twice`, `rule-nodes-twice`: a rule that
    breaks its field table (no dam under `dams`, an id listed twice) isn't
    applied at all, unlike an id that doesn't fit the network."""
    start = dt.date(2019, 10, 1)
    n = 366
    rain = _wave(start, n, 2, 0.9)
    crops, areas = _crop("f", 120000)
    areas.append({"nodeId": "g", "cropId": "c", "areaM2": 60000})
    s = _settings(apanMm=[150, 180, 220, 230, 190, 160, 110, 70, 50, 55, 80, 110], lakeEvapFactor=0.8,
                  effectiveRainFraction=0.6, effectiveRainStoreMm=30,
                  gr4j={"x1": 250, "x2": 0, "x3": 70, "x4": 1.6, "warmupDays": 60})
    reviews = ["09-15", "12-01", "03-01"]
    lifts = ["06-01"]
    if kind == "first-lift":
        reviews, lifts = ["09-01", "12-01", "03-01"], ["09-20", "06-01"]
    elif kind in ("filling", "own"):
        reviews = ["09-15", "10-12", "10-14", "10-16", "10-18", "10-20", "10-24", "10-28", "12-01", "03-01"]
    rule = {
        "reviewDates": reviews, "liftDates": lifts,
        "levels": [
            {"label": "Watch", "belowPct": 0.8, "cuts": {"crops": 0}},
            {"label": "Level 1", "belowPct": 0.5, "cuts": {"crops": 0.3, "domestic": 0.2}},
            {"label": "Level 2", "belowPct": 0.25, "cuts": {"crops": 0.6, "domestic": 1.0, "livestock": 0.5}},
        ],
        "ewrTrigger": {"siteNodeId": None, "level": 3},
    }
    if kind == "own":
        rule["basis"] = "own"
    elif kind == "dams":
        # A dam that isn't listed, and ids that aren't farm dams or farms, left out.
        rule.update(basis="dams", damNodeIds=["g", "u"], nodeIds=["g", "u", "o"])
    elif kind == "rule-dams-empty":
        # A rule that breaks its table isn't applied at all (no restriction column), unlike an id left out.
        rule.update(basis="dams", damNodeIds=[])
    elif kind == "rule-dams-twice":
        rule.update(basis="dams", damNodeIds=["g", "g"])
    elif kind == "rule-nodes-twice":
        rule["nodeIds"] = ["f", "f"]
    s["droughtRestriction"] = rule
    s["allocationMode"] = "cap"
    f_kw: dict = dict(areaKm2=4, damCapacityM3=25000, damInitialPct=0.3, pctRunoffToDam=0.5, damAreaFullM2=8000)
    g_kw: dict = dict(areaKm2=3, damCapacityM3=20000, damInitialPct=0.7, pctRunoffToDam=0.7, damAreaFullM2=6000)
    if kind in ("filling", "own"):
        # The new dam fills fast with no crops on it, past the lower dam, which fills slowly: reviews read it
        # both below and above the lower dam's share, and (under own) between half of θ and θ.
        g_kw.update(damInServiceFrom="2019-10-10", pctRunoffToDam=1)
        f_kw["pctRunoffToDam"] = 0.1
        areas = areas[:1]
    if kind == "own":
        # Exactly at the first level's belowPct on the first day: not below it.
        f_kw["damInitialPct"] = 0.5
    nodes = [
        _node("o", "gauge", None),
        _node("u", "user", "o", userDemandM3Day=[400] * 12, userPriority="senior", userReturnPct=0, userRestrictionPct=0.25),
        _node("f", "farm", "u", **f_kw),
        _node("g", "farm", "f", **g_kw),
    ]
    objs = [{"id": "d", "nodeId": "f", "name": "houses", "category": "domestic", "sizing": "perUnit", "monthlyM3Day": None,
             "count": 200, "litresPerUnitDay": 150, "lossPct": 0, "monthlyFactor": None, "population": 200,
             "returnPct": 0, "priority": "first", "destination": "internal", "enabled": True, "note": ""}]
    alloc = [{"id": "a", "nodeId": "f", "waterSource": "surface", "volumeM3PerYear": 60000, "storageM3": None,
              "validFrom": None, "validTo": None, "months": [], "maxRateM3s": 300 / 86400}]
    m = {"nodes": nodes, "crops": crops, "cropAreas": areas, "transfers": [], "demandObjects": objs,
         "boreholes": [], "allocations": alloc}
    return {"settings": s, "model": m, "series": {"rain_catchment_mm": {"startDate": start.isoformat(), "values": rain}}}


def _zone(gauge: str, gr4j: dict | None, enabled: bool = True) -> dict:
    return {
        "nodeId": gauge, "enabled": enabled, "calibrationStart": None, "calibrationEnd": None, "calibrationFlowKind": None,
        "calibrationExclusions": [], "qualityFlags": None, "gr4j": gr4j, "fitRecord": None,
    }


def calibration_zones_nested(zone_x2: float = -1.0) -> dict:
    """Calibration zones (§2.10n, engine 1.106.0, issue #555) one inside the
    other, under Per unit with the catchment's X2 at 0: u1 drains through
    the ticked gauges g1 then g2, so it takes g1's zone (the first ticked
    gauge on its way down), not g2's; u2 drains to g2 alone and takes g2's;
    u3 joins the outlet beside them, on the catchment's parameters. g1's
    zone has X2 = zone_x2, so the exchange series is written when that is
    not 0 although the catchment's X2 is; at 0 (the second probe) it is not
    written, though an unticked row on g3 holds an X2 of -2. Two years of
    invented rain on the catchment's own gauge."""
    start = dt.date(2019, 1, 1)
    n = (dt.date(2020, 12, 31) - start).days + 1
    nodes = [
        _node("o", "gauge", None),
        _node("g2", "gauge", "o"),
        _node("g1", "gauge", "g2"),
        _node("g3", "gauge", "o"),
        _node("u1", "farm", "g1", areaKm2=3),
        _node("u2", "farm", "g2", areaKm2=2),
        _node("u3", "farm", "g3", areaKm2=4),
    ]
    s = _settings(
        gr4j={"x1": 350, "x2": 0, "x3": 90, "x4": 1.7, "warmupDays": 200},
        unitRain={"mode": "perUnit", "gaugeMapMm": 600, "gaugeMapSource": "invented"},
        calibrationZones=[
            _zone("g1", {"x1": 120, "x2": zone_x2, "x3": 40, "x4": 1.2}),
            _zone("g2", {"x1": 900, "x2": 0, "x3": 250, "x4": 3.1}),
            _zone("g3", {"x1": 60, "x2": -2, "x3": 20, "x4": 0.8}, enabled=False),
        ],
    )
    series = {"rain_catchment_mm": {"startDate": start.isoformat(), "values": _wave(start, n, 0)}}
    return {"settings": s, "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}


def calibration_locations_nearest() -> dict:
    """Calibration locations (§2.10n, engine 1.110.0, issue #659) on a
    Y-shaped network with the outlet not ticked and the rest rule 'nearest':
    the Alpha (ga) and Beta (gb) weirs join the outlet o one hop up each, so
    u3, which joins the outlet itself, takes Alpha's parameters (a tie of
    hops, by name); u5 joins the outlet below the Gamma weir gc (gc drains
    into u5), so u5 takes Gamma's, the nearest upstream on its own river,
    not Alpha's; u2 drains to Beta but takes Alpha's by Parameters from
    (borrowed). Every location has its own X1–X4, so each rule shows in the
    units' runoff. Two years of invented rain on the catchment's own gauge."""
    start = dt.date(2019, 1, 1)
    n = (dt.date(2020, 12, 31) - start).days + 1
    nodes = [
        _node("o", "gauge", None, name="Outlet"),
        _node("ga", "gauge", "o", name="Alpha weir"),
        _node("gb", "gauge", "o", name="Beta weir"),
        _node("u5", "farm", "o", name="Unit 5", areaKm2=2),
        _node("gc", "gauge", "u5", name="Gamma weir"),
        _node("u1", "farm", "ga", name="Unit 1", areaKm2=3),
        _node("u2", "farm", "gb", name="Unit 2", areaKm2=2),
        _node("u4", "farm", "gb", name="Unit 4", areaKm2=1.5),
        _node("u3", "farm", "o", name="Unit 3", areaKm2=4),
        _node("u6", "farm", "gc", name="Unit 6", areaKm2=1),
    ]
    s = _settings(
        gr4j={"x1": 350, "x2": 0, "x3": 90, "x4": 1.7, "warmupDays": 200},
        unitRain={"mode": "perUnit", "gaugeMapMm": 600, "gaugeMapSource": "invented"},
        calibrateAtOutlet=False,
        calibrationRest="nearest",
        unitParamsFrom={"u2": "ga"},
        calibrationZones=[
            _zone("ga", {"x1": 120, "x2": 0, "x3": 40, "x4": 1.2}),
            _zone("gb", {"x1": 900, "x2": 0, "x3": 250, "x4": 3.1}),
            _zone("gc", {"x1": 60, "x2": 0, "x3": 20, "x4": 0.8}),
        ],
    )
    series = {"rain_catchment_mm": {"startDate": start.isoformat(), "values": _wave(start, n, 0)}}
    return {"settings": s, "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}


def calibration_locations_legacy_site() -> dict:
    """Settings from before calibration locations (no calibrateAtOutlet,
    §2.10n, engine 1.110.0): the site is the inner weir w1, with ticked rows
    at w2 (below w1) and w3 (above w1). The row at w2 is read as unticked,
    as older engines ignored it, so the unit draining to w2 takes w1's
    parameters (the catchment's gr4j); the unit above w3 takes w3's, and the
    unit at w1 and the one draining to the outlet take w1's. Two years of
    invented rain on the catchment's own gauge."""
    start = dt.date(2019, 1, 1)
    n = (dt.date(2020, 12, 31) - start).days + 1
    nodes = [
        _node("o", "gauge", None),
        _node("w2", "gauge", "o"),
        _node("w1", "gauge", "w2"),
        _node("w3", "gauge", "w1"),
        _node("u1", "farm", "w1", areaKm2=3),
        _node("u2", "farm", "w2", areaKm2=2),
        _node("u3", "farm", "w3", areaKm2=1.5),
        _node("u4", "farm", "o", areaKm2=4),
    ]
    s = _settings(
        gr4j={"x1": 350, "x2": 0, "x3": 90, "x4": 1.7, "warmupDays": 200},
        unitRain={"mode": "perUnit", "gaugeMapMm": 600, "gaugeMapSource": "invented"},
        calibrationSiteNodeId="w1",
        calibrationZones=[
            _zone("w2", {"x1": 900, "x2": 0, "x3": 250, "x4": 3.1}),
            _zone("w3", {"x1": 120, "x2": 0, "x3": 40, "x4": 1.2}),
        ],
    )
    series = {"rain_catchment_mm": {"startDate": start.isoformat(), "values": _wave(start, n, 0)}}
    return {"settings": s, "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}


def forecast_member_rescaled() -> dict:
    """A member of the forecast-conditioned outlook (issue #620, §2.15d) is an
    ordinary run: 91 days of recorded rain (January–March 2020), then a
    forecast tail for April and May made of the record's own first 61 days
    rescaled month by month, as a member whose analogue is that stretch: April
    × 1.5 (a wetter month than the analogue's), May × 0.4, and the tail's last
    week × 0 (a dry month asked to stay dry). Its dam, demand and EWR run on
    the tail as on any rain (§2.4a, §2.4f, §2.15)."""
    rain = [0.0, 14.0, 3.0, 0.0, 0.0, 22.0, 0.0, 6.5, 0.0, 0.0, 1.5, 9.0, 0.0] * 7
    factor = [1.5] * 30 + [0.4] * 24 + [0.0] * 7
    nodes = [
        _node("o", "gauge", None),
        _node("f", "farm", "o", areaKm2=4, damCapacityM3=150000, damInitialPct=0.3, damMinPct=0.05,
              pctUpstreamToDam=1, pctRunoffToDam=0.3),
    ]
    crops, areas = _crop("f", 400000)
    series = {
        "rain_catchment_mm": {"startDate": "2020-01-01", "values": rain},
        "rain_forecast_mm": {"startDate": "2020-04-01", "values": [r * k for r, k in zip(rain, factor)]},
    }
    s = _settings(ewrPragmaticM3PerDay=[400] * 12, effectiveRainFraction=0)
    return {"settings": s, "model": {"nodes": nodes, "crops": crops, "cropAreas": areas, "transfers": []}, "series": series}


def _climate(doc: dict, rain: list[float], evap: list[float]) -> dict:
    """`doc` under a future climate (issue #621, §2.17): verify/'s scenarioOps
    field, which run_engine.ts applies with applyScenario and model.py itself."""
    op = {"op": "climate.delta", "rainFactorByMonth": rain, "evapFactorByMonth": evap, "label": "SYN-A ssp245 2036-2065", "source": "invented factors"}
    return {**doc, "scenarioOps": [op]}


# Invented factor rows, a different one each calendar month, both sides of 1, the clamp's ends included.
CLIMATE_RAIN = [0.8, 0.5, 1.1, 0.95, 1.5, 0.7, 1.25, 0.9, 1.05, 0.6, 1.2, 1.0]
CLIMATE_EVAP = [1.1, 1.2, 1.05, 1.0, 1.15, 1.3, 0.9, 1.08, 1.12, 1.5, 1.02, 0.95]


def climate_delta() -> dict:
    """A future climate on a dam, a crop and an EWR (§2.17): fourteen months
    of catchment rain with a gap CHIRPS fills and a no-data code, the monthly
    A-pan row under pan coefficient x A-pan, each calendar month at its own
    factor. Demand, dam evaporation, rain on the dam and GR4J all read the
    scaled inputs; the gap's CHIRPS keeps its bias factors (both series move
    by the same factor)."""
    start = dt.date(2019, 11, 1)
    n = (dt.date(2020, 12, 31) - start).days + 1
    catch: list = _wave(start, n, 0)
    for j in range(40, 55):
        catch[j] = None
    catch[200] = -9999.0
    series = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": catch},
        "rain_chirps_mm": {"startDate": start.isoformat(), "values": [round(v * 0.8, 2) for v in _wave(start, n, 0)]},
    }
    nodes = [
        _node("o", "gauge", None),
        _node("f", "farm", "o", areaKm2=6, damCapacityM3=120000, damInitialPct=0.5, damMinPct=0.05,
              pctUpstreamToDam=1, pctRunoffToDam=0.4, damAreaFullM2=30000, returnFlowFraction=0.1, irrigationEfficiency=0.8),
    ]
    crops, areas = _crop("f", 300000)
    s = _settings(apanMm=[150, 190, 230, 240, 200, 170, 110, 80, 55, 55, 75, 105], lakeEvapFactor=0.75,
                  ewrPragmaticM3PerDay=[300] * 12, effectiveRainFraction=0.5)
    doc = {"settings": s, "model": {"nodes": nodes, "crops": crops, "cropAreas": areas, "transfers": []}, "series": series}
    return _climate(doc, CLIMATE_RAIN, CLIMATE_EVAP)


def rain_source_fit_gaps(variant: str) -> dict:
    """Five points §2.4e left open about fitted factors, each on
    `rain_source_fit`'s network (or `rain_source_window`'s). All invented.

    'pool-90': the fitted period starts on 3 July 2016, 90 days. No month
    of it has 90 shared days, and the pooled sample is exactly 90 (and well
    past 50 mm of reference rain): the pooled ratio is fitted, so July,
    August and September each have a factor (the reference era's own ratio
    for the month ÷ the period's pooled one). One day fewer and none has
    (`rain-source-fit-thin`, 83 days).

    'pool-mm-under', 'pool-mm-over': the 50 mm on its own. The fitted
    period is the record's last 101 days (from 2016-06-22), under 90 in any
    one month, so only the millimetres decide. The reference is CHIRPS, set
    to 0.49 mm on every day of the period (49.49 mm in all: no pooled
    ratio, no month has a factor, every day falls through to CHIRPS × the
    §2.4b factor) or 0.5 mm (50.5 mm in all: the
    pooled ratio is fitted and June to September each have a factor), the
    alternative gauge the same multiple of it as before.

    'zero-ratio' pins both sides as the engine does today; the reference
    era's side is provisional (§2.4e, for the client's hydrologist to
    confirm). The alternative gauge reads 0 on every December day of
    the fitted period (124 shared days, the reference rains on all of
    them): its own December ratio is 0, a sample big enough, so the pooled
    ratio doesn't stand in and December has no factor: its days fall
    through to CHIRPS × the §2.4b factor, not to 0 mm of gauge rain. And
    the catchment gauge reads 0 in March 2006, 2007 and 2010 (the 93
    trusted March days of the reference era): the era's March ratio is 0, a
    factor of 0, clamped to 0.25 like any other.

    'as-recorded': accumulations run as recorded. From 13 to 19 October
    2006 (the reference era) the gauge is blank and on the 20th it reads
    70 mm; CHIRPS reads 6 mm a day from the 13th to the 18th and nothing
    from the 19th to the 21st, so the eight days are a detected window. As
    recorded, the 70 mm stays on the 20th in the run, and the window is
    still left out of the fit's catchment side, as §2.4d leaves it out of
    the §2.4b fit: October's ratio doesn't carry 70 mm against no
    reference rain.

    'provenance': the fitted period also carries a `provenance`. The run
    drops that period: its days run on the catchment gauge (10 × CHIRPS
    there) as if it weren't listed, the §2.4b fit reads them, and the 2008
    period stays.

    'window-no-factor': `rain-source-window-gauge-past-alt` with the period
    fitted, from 1 May 2015: 61 shared days with CHIRPS, so no month has a
    factor. The alternative gauge reads to 10 August, past CHIRPS' last day
    (30 June), but a day in a month without a factor falls through, so it
    is no rain the run can use: the run ends on 30 June, and the gauge's
    own readings inside the period (to 30 September) don't hold it either."""
    if variant == "window-no-factor":
        doc = rain_source_window("gauge-past-alt")
        doc["series"]["rain_catchment_alt_mm"]["values"][-1] = 4.0
        p = doc["settings"]["rainSource"][0]
        del p["provenance"]
        p.update(start="2015-05-01", factors="fit", fitReference={"series": "rain_chirps_mm", "fromWaterYear": 2014, "toWaterYear": 2014})
        return doc
    doc = rain_source_fit("thin" if variant in ("pool-90", "pool-mm-under", "pool-mm-over") else "")
    fitted = doc["settings"]["rainSource"][1]
    start = dt.date(2004, 10, 1)
    catch = doc["series"]["rain_catchment_mm"]["values"]
    ch = doc["series"]["rain_chirps_mm"]["values"]
    alt = doc["series"]["rain_catchment_alt_mm"]["values"]
    a0 = dt.date(2008, 1, 1)
    if variant == "pool-90":
        fitted["start"] = "2016-07-03"
    elif variant in ("pool-mm-under", "pool-mm-over"):
        fitted["start"] = "2016-06-22"
        h = 0.49 if variant == "pool-mm-under" else 0.5
        d = dt.date(2016, 6, 22)
        while d <= dt.date(2016, 9, 30):
            ch[(d - start).days] = h
            alt[(d - a0).days] = round(h * (0.8 + 0.05 * d.month), 4)
            d += dt.timedelta(days=1)
    elif variant == "zero-ratio":
        for k in range(len(alt)):
            d = a0 + dt.timedelta(days=k)
            if d.month == 12 and d >= dt.date(2012, 10, 1):
                alt[k] = 0.0
        for k in range(len(catch)):
            d = start + dt.timedelta(days=k)
            if d.month == 3 and d.year in (2006, 2007, 2010):
                catch[k] = 0.0
    elif variant == "as-recorded":
        r = (dt.date(2006, 10, 20) - start).days
        for j in range(r - 7, r):
            catch[j] = None
        catch[r] = 70.0
        for j in range(r - 7, r - 1):
            ch[j] = 6.0
        for j in (r - 1, r, r + 1):
            ch[j] = 0.0
        doc["settings"]["zeroRainRuns"] = {
            "mode": "missing", "keepDry": [], "missing": [], "accumulationMode": "asRecorded", "keepReadings": [], "addAccumulations": [],
        }
    elif variant == "provenance":
        fitted["provenance"] = {"source": "invented", "fittedFrom": "2005-10-01", "fittedTo": "2010-09-30", "method": "invented"}
    else:
        raise ValueError(variant)
    return doc


def keep_readings(variant: str) -> dict:
    """`keepReadings` (§2.4d): a detection whose reading day is inside a kept
    period is confirmed as one day's rain. It stays as recorded and counts
    in the fits. Each case holds a second, unconfirmed detection as the
    control, and the kept period is the reading day alone. All invented.

    'chirps-fit' (§2.4b): October 2018 to September 2022, CHIRPS 2–6 mm a
    day, the gauge 1.5 × CHIRPS. From 13 to 19 October 2019 the gauge is
    blank and on the 20th it reads 70 mm; CHIRPS reads 6 mm a day from the
    13th to the 18th and nothing from the 19th to the 21st: a detected
    window, and its reading is kept. The same in October 2020 is not
    confirmed. The kept 70 mm stays on its day and enters October's factor
    (its own sample: over 90 shared days), which the seven blank days
    before it are then filled at, as any blank day is; the 2020 window is
    spread and left out of the fit.

    'outage': `outage-reading-set-aside` twice over: a 30 mm reading after
    150 blank days, kept, and another after 160 blank days, not confirmed.
    The kept reading runs as recorded (30 mm on its day); the other is set
    aside (CHIRPS fills its day, 0 mm).

    'fit', 'fit-as-recorded' (§2.4e): `rain-source-fit`'s network with the
    'chirps-fit' window in October 2006 (kept) and October 2007 (not
    confirmed), both in the fitted period's reference era, with
    accumulations spread and run as recorded. In either mode the kept
    70 mm enters the catchment side of October's ratio, and the
    unconfirmed window's days stay out of it."""
    kept = lambda day: [{"start": day, "end": day, "reason": "invented: the observer's log has a thunderstorm that day"}]

    def window(catch: list, ch: list, r: int) -> None:
        for j in range(r - 7, r):
            catch[j] = None
        catch[r] = 70.0
        for j in range(r - 7, r - 1):
            ch[j] = 6.0
        for j in (r - 1, r, r + 1):
            ch[j] = 0.0

    if variant == "outage":
        days = 400
        catch: list = [1.0] * days
        ch = [0.0] * days
        for first, reading in ((20, 170), (200, 360)):
            for j in range(first, reading):
                catch[j] = None
            catch[reading] = 30.0
            for j in range(first, reading - 1):
                ch[j] = 2.0
        for j in range(20):
            catch[j] = 0.0
        nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=5)]
        series = {
            "rain_catchment_mm": {"startDate": "2020-01-01", "values": catch},
            "rain_chirps_mm": {"startDate": "2020-01-01", "values": ch},
        }
        zr = {"mode": "missing", "keepDry": [], "missing": [], "accumulationMode": "spread", "keepReadings": kept("2020-06-19"), "addAccumulations": []}
        return {"settings": _settings(zeroRainRuns=zr), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}
    if variant == "chirps-fit":
        start = dt.date(2018, 10, 1)
        n = (dt.date(2022, 9, 30) - start).days + 1
        ch = [2.0 + (k % 5) for k in range(n)]
        catch = [1.5 * h for h in ch]
        window(catch, ch, (dt.date(2019, 10, 20) - start).days)
        window(catch, ch, (dt.date(2020, 10, 20) - start).days)
        nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=5)]
        series = {
            "rain_catchment_mm": {"startDate": start.isoformat(), "values": catch},
            "rain_chirps_mm": {"startDate": start.isoformat(), "values": ch},
        }
        zr = {"mode": "missing", "keepDry": [], "missing": [], "accumulationMode": "spread", "keepReadings": kept("2019-10-20"), "addAccumulations": []}
        return {"settings": _settings(zeroRainRuns=zr, chirpsBiasCorrection="monthly"), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}
    if variant not in ("fit", "fit-as-recorded"):
        raise ValueError(variant)
    doc = rain_source_fit()
    start = dt.date(2004, 10, 1)
    catch = doc["series"]["rain_catchment_mm"]["values"]
    ch = doc["series"]["rain_chirps_mm"]["values"]
    window(catch, ch, (dt.date(2006, 10, 20) - start).days)
    window(catch, ch, (dt.date(2007, 10, 20) - start).days)
    doc["settings"]["zeroRainRuns"] = {
        "mode": "missing", "keepDry": [], "missing": [], "accumulationMode": "asRecorded" if variant == "fit-as-recorded" else "spread",
        "keepReadings": kept("2006-10-20"), "addAccumulations": [],
    }
    return doc


def rain_source_over_dropped() -> dict:
    """A later period over a dropped one (§2.4e): `rain-source-fit-provenance`
    (the fitted period, October 2012 to September 2016, carries a
    `provenance`, so the run drops it and treats its days as if it weren't
    listed) with a third period listed after it, inside its span: water
    year 2013 on fixed factors of 0.9. Nothing is listed over those days
    once the fitted period is gone, so the third period stays: the
    alternative gauge × 0.9 there (its blank June 2014 on CHIRPS × the
    §2.4b factor), and the rest of the dropped period's days on the
    catchment gauge."""
    doc = rain_source_fit_gaps("provenance")
    prov = {"source": "invented", "fittedFrom": "2005-10-01", "fittedTo": "2007-09-30", "method": "invented"}
    doc["settings"]["rainSource"].append({
        "start": "2013-10-01", "end": "2014-09-30", "series": "rain_catchment_alt_mm", "factors": [0.9] * 12, "provenance": prov,
        "reason": "invented: the gauge's funnel was blocked that year",
    })
    return doc


def dated_lists(variant: str) -> dict:
    """Keep-dry periods (§2.4c, with §2.4b's keep-dry guard) and listed
    accumulations (§2.4d `addAccumulations`), on one invented network:
    October 2012 to September 2019, CHIRPS 2-6 mm a day in the wet months
    (October to March) and 1-3 mm in the dry, the catchment gauge CHIRPS x
    (1.2 + 0.05 x the calendar month), × 1.4 more in water year 2014.
    A blank week every April shows the factors. `zero_run` writes a flagged
    run (over 60 wet-season days) under a chosen CHIRPS; `window` a reading
    after seven blank days that §2.4d detects.

    'keep-dry': two flagged runs, October 2014 to January 2015 (kept: 3 mm of
    CHIRPS every sixth day, nothing the guard doubts) and the same months of
    2016 (3 mm every day, not kept). The kept days stay 0, count in the fit,
    and end no unread stretch, so the 60 mm reading after them is one day's
    rain; the reading after the other run is set aside.
    'keep-dry-part': the period covers December 2014 only, and January 2015
    is listed as missing too, on both lists from the 1st to the 10th.
    'keep-dry-doubted': the kept run under 5 mm of CHIRPS a day, far over a
    quarter of the usual annual rain: water year 2014 leaves the fit whole,
    and the days still run dry.
    'keep-dry-doubted-two-years': the kept run crosses 1 October 2014
    (August to December), so water years 2013 and 2014 both leave the fit.
    'keep-dry-share': the kept run's corrected CHIRPS over 50 mm and under a
    quarter of the annual rain: not doubted.
    'keep-dry-floor': everything x 0.1, a dry record whose quarter is under
    50 mm, and the kept run's CHIRPS between the two: not doubted.
    'keep-dry-corrected': raw CHIRPS on the kept days is under the limit, as
    it is at factors that count the kept zeros; at the factors fitted without
    any flagged day it is over: doubted.
    'keep-dry-ranges': the same with listed fit ranges, whose own factor for
    the kept days would put it under: the guard reads the whole record's.
    'keep-dry-raw': 'keep-dry-corrected' with `chirpsBiasCorrection` 'none':
    the guard reads raw CHIRPS, so the run isn't doubted; seen in the
    detection, which uses the factors in either mode.
    'keep-dry-corrected-window': the same reading with the correction on: the
    run is doubted, so its water year is out of the detection's factors too
    and the reading isn't an accumulation.
    'keep-dry-two-runs': two kept runs, each under the limit and together
    over it: each run is judged on its own, so neither is doubted.
    'keep-dry-as-recorded': 'keep-dry' in zero-run mode 'asRecorded': the
    kept days stay out of the fit like every flagged day, and the period
    drops no detection.
    'keep-dry-detections': three detected windows and a reading set aside
    after an outage; a keep-dry period on one blank day of the first, on the
    reading of the second (confirmed under `keepReadings` as well) and on the
    outage's reading drops those; the third is spread.
    'keep-dry-rain-source-fit': 'keep-dry-doubted' under a fitted rain-source
    period (§2.4e): the catchment side leaves out flagged runs not kept dry
    and low-vs-CHIRPS years, and says nothing of the guard, so the doubted
    year stays in it.

    'listed': windows listed by hand. (1) A water-year-free date range of 10
    days with a second reading inside it: its total is both. (2) One over a
    detected window's last days and the day after its reading: the listed one
    wins. (3) One CHIRPS is dry over, 5 mm read inside it: the whole total
    stays on its last day, the others run 0. (4) One over a reading set aside after an outage and its
    last 20 blank days. (5) One that overlaps (1) and starts
    after it, though listed before it: skipped, since the earlier by date
    wins. (6) One that overlaps only (5): taken. (7) One that touches a
    missing day: skipped. (8) One whose reading is kept under
    `keepReadings`, which names detections only: spread.
    'listed-as-recorded': the same with accumulations run as recorded: every
    reading on its day, every listed day still out of the fit.
    'listed-zero-run': a listed window over the end of a flagged run and its
    reading: the window's days aren't filled as well, the run's others are.
    'listed-zero-run-as-recorded': accumulations as recorded: the run's days
    in the window are filled, and the reading stays on its day.
    'listed-keep-dry': the run is kept dry, and the window over its last 30
    days spread all the same: keep-dry drops detections, not listed windows.
    'listed-in-keep-dry-guard': 'keep-dry-corrected' with a listed window over
    the kept run's last 30 days: those are spread, not kept dry, and what is
    left is under the limit, so nothing is doubted.
    'keep-dry-short-record': two years less four months, too short for a
    climatology, so no usual annual rain: the guard's limit is 50 mm, and
    the 200 kept days' 100 mm is over it.
    'listed-rain-source': a window that touches a rain-source period is
    skipped, as if the period were listed missing (§2.4e).
    'listed-water-year': a listed water year (2015): its last day,
    30 September 2016, is the reading day and its total the year's."""
    start = dt.date(2012, 10, 1)
    n = (dt.date(2019, 9, 30) - start).days + 1
    at = lambda y, m, d: (dt.date(y, m, d) - start).days
    scale = 0.1 if variant == "keep-dry-floor" else 1.0
    ch: list = []
    catch: list = []
    for k in range(n):
        d = start + dt.timedelta(days=k)
        h = (2.0 + k % 5 if d.month >= 10 or d.month <= 3 else 1.0 + k % 3) * scale
        ch.append(h)
        wet_year = dt.date(2014, 10, 1) <= d <= dt.date(2015, 9, 30)
        catch.append(None if d.month == 4 and d.day <= 7 else round(h * (1.2 + 0.05 * d.month) * (1.4 if wet_year else 1.0), 4))

    def zero_run(a: int, b: int, chirps) -> None:
        for j in range(a, b + 1):
            catch[j] = 0.0
            ch[j] = chirps(j - a)

    def reading(r: int, mm: float) -> None:
        catch[r] = mm
        for j in (r - 1, r, r + 1):
            ch[j] = 0.0

    def window(r: int, mm: float = 60.0) -> None:
        for j in range(r - 7, r):
            catch[j] = None
            ch[j] = 3.0 + j % 4
        reading(r, mm)

    def outage(r: int, days: int, mm: float = 60.0) -> None:
        for j in range(r - days, r):
            catch[j] = None
        reading(r, mm)

    def period(a: int, b: int) -> dict:
        iso = lambda j: (start + dt.timedelta(days=j)).isoformat()
        return {"start": iso(a), "end": iso(b), "reason": "invented: the station's log"}

    zr: dict = {"mode": "missing", "keepDry": [], "missing": [], "accumulationMode": "spread", "keepReadings": [], "addAccumulations": []}
    settings: dict = {"chirpsBiasCorrection": "monthly"}
    a, b = at(2014, 10, 1), at(2015, 1, 31)
    a2, b2 = at(2016, 10, 1), at(2017, 1, 31)
    drizzle = lambda i: 3.0 if i % 6 == 0 else 0.0
    if variant in ("keep-dry", "keep-dry-part", "keep-dry-as-recorded"):
        zero_run(a, b, drizzle)
        reading(b + 1, 60.0)
        zero_run(a2, b2, lambda i: 3.0)
        reading(b2 + 1, 60.0)
        zr["keepDry"] = [period(a, b)]
        if variant == "keep-dry-part":
            zr["keepDry"] = [period(at(2014, 12, 1), at(2014, 12, 31)), period(at(2015, 1, 1), at(2015, 1, 10))]
            zr["missing"] = [period(at(2015, 1, 1), at(2015, 1, 31))]
        if variant == "keep-dry-as-recorded":
            zr["mode"] = "asRecorded"
            window(at(2015, 11, 20))
            zr["keepDry"].append(period(at(2015, 11, 15), at(2015, 11, 15)))
    elif variant in ("keep-dry-doubted", "keep-dry-rain-source-fit"):
        zero_run(a, b, lambda i: 5.0)
        zr["keepDry"] = [period(a, b)]
        if variant == "keep-dry-rain-source-fit":
            alt = [round(h * 1.1, 4) for h in ch[at(2017, 10, 1):]]
            settings["rainSource"] = [{
                "start": "2017-10-01", "end": "2019-09-30", "series": "rain_catchment_alt_mm", "factors": "fit",
                "fitReference": {"series": "rain_chirps_mm", "fromWaterYear": 2012, "toWaterYear": 2016}, "reason": "invented: the gauge closed",
            }]
    elif variant == "keep-dry-doubted-two-years":
        a = at(2014, 8, 1)
        b = at(2014, 12, 31)
        zero_run(a, b, lambda i: 5.0)
        zr["keepDry"] = [period(a, b)]
    elif variant == "keep-dry-share":
        zero_run(a, b, lambda i: 1.0)
        zr["keepDry"] = [period(a, b)]
    elif variant == "keep-dry-floor":
        zero_run(a, b, lambda i: 0.23)
        zr["keepDry"] = [period(a, b)]
    elif variant == "keep-dry-short-record":
        # From 1 January 2014 to 31 August 2015: 60 days or fewer in each of September to December.
        first = at(2014, 1, 1)
        zero_run(at(2014, 10, 1), at(2015, 4, 18), lambda i: 0.5)
        zr["keepDry"] = [period(at(2014, 10, 1), at(2015, 4, 18))]
        start, ch, catch = dt.date(2014, 1, 1), ch[first:at(2015, 8, 31) + 1], catch[first:at(2015, 8, 31) + 1]
    elif variant == "keep-dry-two-runs":
        for a, b in ((a, b), (a2, b2)):
            zero_run(a, b, lambda i: 1.3)
            zr["keepDry"].append(period(a, b))
    elif variant in ("keep-dry-corrected", "keep-dry-ranges", "keep-dry-raw", "keep-dry-corrected-window", "listed-in-keep-dry-guard"):
        zero_run(a, b, lambda i: 2.0 if variant == "keep-dry-ranges" else 2.1)
        zr["keepDry"] = [period(a, b)]
        if variant == "listed-in-keep-dry-guard":
            reading(b + 1, 60.0)
            zr["addAccumulations"] = [period(b - 29, b + 1)]
        if variant == "keep-dry-ranges":
            settings["chirpsFitPeriod"] = [
                {"fromWaterYear": 2012, "toWaterYear": 2013, "reason": "invented: the first network"},
                {"fromWaterYear": 2014, "toWaterYear": 2018, "reason": "invented: the second"},
            ]
            for j in range(at(2013, 10, 1)):
                catch[j] = None if catch[j] is None else round(catch[j] * 1.4, 4)
        if variant in ("keep-dry-raw", "keep-dry-corrected-window"):
            if variant == "keep-dry-raw":
                settings["chirpsBiasCorrection"] = "none"
            r = at(2015, 11, 20)
            window(r)
            ch[r - 1] = RAW_READING_DAY_MM
    elif variant == "keep-dry-detections":
        rs = [at(2013, 11, 20), at(2014, 11, 20), at(2015, 11, 20)]
        for r in rs:
            window(r)
        out = at(2016, 12, 20)
        outage(out, 40)
        zr["keepDry"] = [period(rs[0] - 5, rs[0] - 5), period(rs[1], rs[1]), period(out, out)]
        zr["keepReadings"] = [period(rs[1], rs[1])]
    elif variant in ("listed", "listed-as-recorded"):
        if variant == "listed-as-recorded":
            zr["accumulationMode"] = "asRecorded"
        w1 = at(2013, 2, 10)
        for j in range(w1 - 9, w1):
            catch[j] = None
        catch[w1 - 4] = 12.0
        catch[w1] = 45.0
        w2 = at(2013, 11, 20)
        window(w2)
        catch[w2 + 1] = 9.0
        w3 = at(2014, 1, 20)
        for j in range(w3 - 5, w3 + 1):
            catch[j] = None if j < w3 else 33.0
            ch[j] = 0.0
        catch[w3 - 2] = 5.0
        w4 = at(2014, 12, 20)
        outage(w4, 40)
        w7 = at(2016, 2, 10)
        for j in range(w7 - 5, w7):
            catch[j] = None
        w8 = at(2016, 12, 20)
        window(w8)
        zr["missing"] = [period(w7 - 5, w7 - 5)]
        zr["keepReadings"] = [period(w8, w8)]
        zr["addAccumulations"] = [
            period(w1 - 2, w1 + 6), period(w1 + 5, w1 + 12), period(w1 - 9, w1), period(w2 - 3, w2 + 1), period(w3 - 5, w3), period(w4 - 20, w4),
            period(w7 - 5, w7), period(w8 - 7, w8),
        ]
    elif variant in ("listed-zero-run", "listed-zero-run-as-recorded", "listed-keep-dry"):
        zero_run(a, b, drizzle if variant == "listed-keep-dry" else lambda i: 3.0 + i % 2)
        reading(b + 1, 60.0)
        zr["addAccumulations"] = [period(b - 29, b + 1)]
        if variant == "listed-zero-run-as-recorded":
            zr["accumulationMode"] = "asRecorded"
        if variant == "listed-keep-dry":
            zr["keepDry"] = [period(a, b)]
    elif variant == "listed-rain-source":
        prov = {"source": "invented", "fittedFrom": "2012-10-01", "fittedTo": "2014-09-30", "method": "invented"}
        settings["rainSource"] = [{"start": "2017-01-01", "end": "2017-06-30", "series": "rain_catchment_alt_mm", "factors": [1.1] * 12, "provenance": prov, "reason": "invented: the gauge was moved"}]
        alt = [round(h * 1.3, 4) for h in ch[at(2017, 1, 1):at(2017, 6, 30) + 1]]
        zr["addAccumulations"] = [period(at(2016, 12, 20), at(2017, 1, 1)), period(at(2017, 6, 30), at(2017, 7, 9)), period(at(2017, 7, 5), at(2017, 7, 12))]
    elif variant == "listed-water-year":
        zr["addAccumulations"] = [{"waterYear": 2015, "reason": "invented: read once a year"}]
    else:
        raise ValueError(variant)
    settings["zeroRainRuns"] = zr
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=5)]
    series = {
        "rain_catchment_mm": {"startDate": start.isoformat(), "values": catch},
        "rain_chirps_mm": {"startDate": start.isoformat(), "values": ch},
    }
    if "rainSource" in settings:
        series["rain_catchment_alt_mm"] = {"startDate": settings["rainSource"][0]["start"], "values": alt}
    return {"settings": _settings(**settings), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}


# CHIRPS on the day before 'keep-dry-raw's detected reading (60 mm): × November's factor it is under or over a quarter
# of the reading, by whether water year 2014 is in the fit.
RAW_READING_DAY_MM = 8.5

DATED_LISTS = (
    "keep-dry", "keep-dry-part", "keep-dry-doubted", "keep-dry-doubted-two-years", "keep-dry-share", "keep-dry-floor", "keep-dry-corrected",
    "keep-dry-ranges", "keep-dry-raw", "keep-dry-corrected-window", "keep-dry-two-runs", "keep-dry-short-record", "keep-dry-as-recorded", "keep-dry-detections", "keep-dry-rain-source-fit",
    "listed", "listed-as-recorded", "listed-zero-run", "listed-zero-run-as-recorded", "listed-keep-dry", "listed-in-keep-dry-guard",
    "listed-rain-source", "listed-water-year",
)


def negative_chirps() -> dict:
    """CHIRPS −9999 (the product's no-data code) on three blank days (§2.4b):
    no reading, so the first two take the forecast and the third, which the
    forecast lacks, has no rain value."""
    days = 60
    catch: list = [2.0] * days
    ch: list = [3.0] * days
    for j in (20, 21, 40):
        catch[j] = None
        ch[j] = -9999.0
    nodes = [_node("o", "gauge", None), _node("f", "farm", "o", areaKm2=5)]
    series = {
        "rain_catchment_mm": {"startDate": "2020-01-01", "values": catch},
        "rain_chirps_mm": {"startDate": "2020-01-01", "values": ch},
        "rain_forecast_mm": {"startDate": "2020-01-21", "values": [7.0, 8.0]},
    }
    return {"settings": _settings(), "model": {"nodes": nodes, "crops": [], "cropAreas": [], "transfers": []}, "series": series}


PROBES = {
    "forecast-tail-warmup": forecast_tail_warmup(),
    "band-and-room": band_and_room(),
    "room-while-sending": room_while_sending(),
    "accumulation-window-run": accumulation_window_run(),
    "outage-reading-set-aside": outage_reading_set_aside(),
    "short-blank-run-window": short_blank_run_window(),
    "flagged-zero-run-outage": flagged_zero_run_outage(),
    "low-vs-chirps-median": low_vs_chirps_median(),
    "negative-reading": negative_reading(),
    "negative-chirps": negative_chirps(),
    "chirps-fit-ranges-nearest": chirps_fit_ranges("nearest"),
    "chirps-fit-ranges-record": chirps_fit_ranges("record"),
    "chirps-fit-ranges-record-pooled": chirps_fit_ranges("record-pooled"),
    "chirps-fit-ranges-short": chirps_fit_ranges("short"),
    "chirps-fit-ranges-off-record": chirps_fit_ranges("off-record"),
    "chirps-fit-ranges-accumulation": chirps_fit_ranges_accumulation(),
    "chirps-fit-ranges-invalid-empty": chirps_fit_ranges("empty"),
    "chirps-fit-ranges-invalid-overlap": chirps_fit_ranges("overlap"),
    "chirps-fit-ranges-invalid-backwards": chirps_fit_ranges("backwards"),
    "chirps-fit-ranges-invalid-no-reason": chirps_fit_ranges("no-reason"),
    "chirps-fit-ranges-invalid-blank-reason": chirps_fit_ranges("blank-reason"),
    "chirps-fit-ranges-invalid-fractional": chirps_fit_ranges("fractional"),
    "chirps-fit-ranges-invalid-overlap-later-first": chirps_fit_ranges("overlap-later-first"),
    "chirps-fit-ranges-invalid-mixed": chirps_fit_ranges("mixed"),
    "chirps-fit-ranges-invalid-year-low": chirps_fit_ranges("year-low"),
    "chirps-fit-ranges-invalid-year-high": chirps_fit_ranges("year-high"),
    "chirps-fit-ranges-invalid-long-reason": chirps_fit_ranges("long-reason"),
    "chirps-fit-ranges-invalid-reason-not-text": chirps_fit_ranges("reason-not-text"),
    "chirps-fit-ranges-invalid-unknown-field": chirps_fit_ranges("unknown-field"),
    "chirps-fit-ranges-invalid-not-an-object": chirps_fit_ranges("not-an-object"),
    "chirps-fit-ranges-invalid-unknown-mode": chirps_fit_ranges("unknown-mode"),
    "chirps-fit-ranges-invalid-over-100": chirps_fit_ranges("over-100"),
    "chirps-fit-ranges-reason-500": chirps_fit_ranges("reason-500"),
    # Rain-source periods (§2.4e), fixed factors.
    "rain-source-periods": rain_source_periods(),
    "rain-source-periods-ends-before": rain_source_periods("ends-before"),
    "rain-source-window-alt-past-period": rain_source_window("alt-past-period"),
    "rain-source-window-gauge-past-alt": rain_source_window("gauge-past-alt"),
    # Periods beside a gauge MAP (§2.4h rule 2) and beside a reference gauge.
    "rain-source-gauge-map": rain_source_gauge_map(),
    "rain-source-reference": rain_source_reference(),
    # Fitted factors ('fit').
    "rain-source-fit": rain_source_fit(),
    "rain-source-fit-reanalysis": rain_source_fit("reanalysis"),
    "rain-source-fit-thin": rain_source_fit("thin"),
    # What §2.4e left open about a fit (2026-12-26): the pooled minimum, a zero ratio, accumulations as
    # recorded, a provenance on a fitted period, and the run window in a month without a factor.
    "rain-source-fit-pool-90": rain_source_fit_gaps("pool-90"),
    "rain-source-fit-pool-mm-under": rain_source_fit_gaps("pool-mm-under"),
    "rain-source-fit-pool-mm-over": rain_source_fit_gaps("pool-mm-over"),
    # As the engine does today; the reference-era side is provisional (§2.4e).
    "rain-source-fit-zero-ratio": rain_source_fit_gaps("zero-ratio"),
    "rain-source-fit-as-recorded": rain_source_fit_gaps("as-recorded"),
    "rain-source-fit-provenance": rain_source_fit_gaps("provenance"),
    "rain-source-fit-window-no-factor": rain_source_fit_gaps("window-no-factor"),
    # A later period over a dropped one: the dropped period's span is no period's.
    "rain-source-over-dropped": rain_source_over_dropped(),
    # `keepReadings` (§2.4d): a kept reading in the §2.4b fit, after an outage, and in a fitted period's catchment
    # side (§2.4e) with accumulations spread and as recorded; each beside an unconfirmed detection.
    "keep-readings-chirps-fit": keep_readings("chirps-fit"),
    "keep-readings-outage": keep_readings("outage"),
    "keep-readings-fit": keep_readings("fit"),
    "keep-readings-fit-as-recorded": keep_readings("fit-as-recorded"),
    # Keep-dry periods, the keep-dry guard and listed accumulations (§2.4b–d), and the precedence between the lists.
    **{f"dated-{v}": dated_lists(v) for v in DATED_LISTS},
    "zero-catchment-area": zero_catchment_area(),
    "binding-site-tie": binding_site_tie(),
    "scaled-no-demand-tail-year": scaled_no_demand_tail_year(),
    "full-allocation-tail-new-year": full_allocation_tail_new_year(),
    "trigger-hysteresis": trigger_hysteresis(),
    "junior-user": junior_user(),
    "priority-user-fixed-restriction": priority_user_fixed_restriction(),
    "offtake-keep-bands": offtake_keep_bands(),
    # Off-takes sized by a diversion curve (engine 1.113.0).
    "diversion-curve-canal": diversion_curve_canal(),
    # Splits between destinations and a maximum or a formula by month (engine 1.114.0).
    "split-40-60-canal": split_40_60_canal(),
    "split-demand": split_demand(),
    "monthly-formula-mix": monthly_formula_mix(),
    "cap-before-licence": cap_before_licence(),
    "offtake-into-capped-unit": offtake_into_capped_unit(),
    "cap-licence-from-september": cap_licence_from_september(),
    "full-allocation-gap-year": full_allocation_gap_year(),
    "offtake-release-keep-and-floor": offtake_release_keep_and_floor(),
    "dam-rules-rationing-and-release": dam_rules_rationing_and_release(),
    "transfer-out-of-catchment": transfer_out_of_catchment(),
    "transfer-out-of-catchment-cap": transfer_out_of_catchment_cap(),
    "transfer-out-of-catchment-cap-river": transfer_out_of_catchment_cap_river(),
    "unit-rain-rules": unit_rain_rules(),
    "unit-rain-forecast-warmup": unit_rain_forecast_warmup(),
    "unit-rain-map-period": unit_rain_map_period(),
    "unit-rain-no-land-unit": unit_rain_no_land_unit(),
    "unit-rain-reference": unit_rain_reference(),
    "unit-rain-reference-not-land": unit_rain_reference_not_land(),
    "baseflow-loss-and-gain": baseflow_loss_and_gain(),
    # Issue #500's decisions.
    "unit-rain-reference-kunit": unit_rain_reference_kunit(),
    "unit-rain-chirps-driver-reference": unit_rain_chirps_driver("reference"),
    "unit-rain-chirps-driver-bias": unit_rain_chirps_driver("bias"),
    "unit-rain-chirps-driver-none": unit_rain_chirps_driver("none"),
    "unit-rain-unusable-chirps": unit_rain_unusable_chirps(),
    "unit-rain-forecast-gefs": unit_rain_forecast_gefs(),
    "unit-rain-forecast-gefs-noref": unit_rain_forecast_gefs_noref(),
    "unit-rain-forecast-other": unit_rain_forecast_other(),
    "unit-rain-gauge-checks": unit_rain_gauge_checks(),
    "unit-rain-gauge-catchment-settings": unit_rain_gauge_catchment_settings(),
    "unit-rain-reference-checked": unit_rain_reference_checked(),
    "unit-rain-reference-unit-gauge-checked": unit_rain_reference_unit_gauge_checked(),
    "pool-storage-only": pool_storage_only(),
    # Rainfall stations (issue #553).
    "station-units": station_units(),
    "station-patch": station_patch(),
    "station-pairing-refused": station_pairing_refused(),
    "station-pairing-as-recorded": station_pairing_as_recorded(),
    "station-catchment": station_catchment(),
    "station-catchment-map": station_catchment_map(),
    "station-catchment-window": station_catchment_window(),
    "station-catchment-reference": station_catchment_reference(),
    "station-catchment-rule2": station_catchment_rule2(),
    "station-catchment-rule2-no-map": station_catchment_rule2_no_map(),
    # The EWR split (issue #553 round 4).
    "ewr-split-station-units": ewr_split_station_units(),
    "ewr-split-short-run": ewr_split_short_run(),
    "ewr-split-fragmentation": ewr_split_fragmentation(),
    # Fragmentation retired (issue #658): a project that never set unitRain runs Per unit.
    "fragmentation-retired-unset": fragmentation_retired_unset(),
    "unit-shares-senior-user": unit_shares_senior_user(),
    # Daily reference ET (issue #604 R5-E).
    "daily-et0-monthly-pe": daily_et0_monthly_pe(),
    "daily-et0-pan-pe": daily_et0_monthly_pe("pan"),
    "daily-et0-zero-row": daily_et0_monthly_pe(zero_row=True),
    # The daily A-pan record (§2.3a).
    "apan-daily": apan_daily(),
    "apan-daily-monthly-pe": apan_daily("monthly"),
    "apan-daily-only": apan_daily(monthly_zero=True),
    "apan-daily-no-pet": apan_daily(monthly_zero=True, coeff_gap=True),
    "apan-daily-outside-run": apan_daily(monthly_zero=True, outside_run=True),
    # Demand factors by part and dated demand factors (§2.3 item 4a).
    "demand-parts-windows": demand_parts_and_windows(),
    "demand-parts-windows-from": demand_parts_and_windows("2020-02-10"),
    # Land cover (§2.5a).
    "land-cover-q75": land_cover(),
    "land-cover-odd-days": land_cover(37),
    "land-cover-baseflow": land_cover(baseflow=True),
    "land-cover-ewr": land_cover(120, ewr=True),
    "land-cover-forecast-tail": land_cover(tail=True),
    # Development that changes during a run (§2.7g).
    "development-sediment": development("sediment"),
    "development-curve-none": development("curve-none"),
    "development-in-service": development("in-service"),
    "development-in-service-trigger": development("in-service-trigger"),
    "development-in-service-trigger-zero": development("in-service-trigger-zero"),
    "development-in-service-emergency": development("in-service-emergency"),
    "development-filled-run-of-river": development("filled-run-of-river"),
    "development-abstraction": development("abstraction"),
    "development-abstraction-gap-year": development("abstraction-gap-year"),
    "development-rate-no-survey": development("rate-no-survey"),
    # Phase 2b: drought restrictions (§2.7i).
    "drought-first-review": drought("first-review"),
    "drought-first-lift": drought("first-lift"),
    "drought-filling": drought("filling"),
    "drought-own": drought("own"),
    "drought-dams": drought("dams"),
    "drought-rule-dams-empty": drought("rule-dams-empty"),
    "drought-rule-dams-twice": drought("rule-dams-twice"),
    "drought-rule-nodes-twice": drought("rule-nodes-twice"),
    # The forecast-conditioned outlook's member (issue #620 step 6).
    "forecast-member-rescaled": forecast_member_rescaled(),
    # Future climate (issue #621, §2.17): the op on a dam, then on the per-unit rules (the MAPs by the annual
    # factor: rule 3's level moves, rule 2's ratio doesn't), the stations' MAPs and a monthly PE row with daily ET.
    "climate-delta": climate_delta(),
    "climate-delta-unit-map": _climate(unit_rain_rules(), CLIMATE_RAIN, CLIMATE_EVAP),
    "climate-delta-stations": _climate(station_units(), CLIMATE_RAIN, CLIMATE_EVAP),
    "climate-delta-monthly-pe": _climate(daily_et0_monthly_pe(), CLIMATE_RAIN, CLIMATE_EVAP),
    # Calibration zones (issue #555).
    "calibration-zones-nested": calibration_zones_nested(),
    "calibration-zones-no-exchange": calibration_zones_nested(0.0),
    # Calibration locations (issue #659): the nearest rule on a Y, a borrowed unit.
    "calibration-locations-nearest": calibration_locations_nearest(),
    "calibration-locations-legacy-site": calibration_locations_legacy_site(),
}
