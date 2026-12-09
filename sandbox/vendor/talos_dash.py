"""Dashboard scaffold for the Talos sandbox.

The *chrome* of a dashboard — the HTML shell, the inlined chart bundle, the
grid, the KPI tiles, light/dark theming, per-chart error isolation, resize
handling — is identical every single time and carries no information about the
user's question. Regenerating it per request is the dominant cost of a dashboard
turn, so it lives here instead.

What stays free is the part that should vary: which charts, and what data. Build
chart specs with echarts(option) or the compatibility builders below and pass
them to `dashboard()`.

    import sys; sys.path.insert(0, "/opt/talos/vendor")
    import talos_dash as td          # import the module — a `from ... import a, b`
                                     # list turns every builder you forgot into
                                     # a NameError and a wasted round trip
    td.dashboard(
        "output/dashboard.html",
        title="Umsatz 2023–2025",
        subtitle="Quartalszahlen, Stand 03/2026",
        kpis=[td.kpi("Nettoumsatz", "45,2 Mio. €", "+3,1 %", "up")],
        charts=[
            td.chart("trend", "Entwicklung", td.line(quarters, {"Ist": ist, "Plan": plan}), span=2),
            td.chart("top", "Top-Kunden", td.hbar(names, values)),
        ],
    )

Single-series builders (bar, hbar, area, pie, histogram) take a flat sequence of
numbers; multi-series builders (line, grouped_bar, stacked_bar, radar) take a
{"name": [numbers]} mapping. Colour is not yours to set — see the Colour section.

Each builder returns a plain dict spec. echarts(option) exposes the full Apache
ECharts API, including explicit js() callbacks and setup for maps/events. The
older convenience builders use TanStack Charts and retain their strict schema.
Both engines are bundled at image build time; a page inlines only what it uses.

Everything is self-contained: the workspace has no network and the preview
iframe runs under a CSP that blocks every outbound request, so a CDN <script
src> yields a permanently blank page.
"""

from __future__ import annotations

import base64
import json
import html as html_lib
import math
import os
import re
from pathlib import Path
from typing import Any, Mapping, Sequence

VENDOR = Path("/opt/talos/vendor")
BUNDLE = VENDOR / "talos-charts.js"
ECHARTS_BUNDLE = VENDOR / "echarts.min.js"
ECHARTS_ADAPTER = Path(__file__).with_name("echarts-runtime.js")
DASHBOARD_VIEW = Path(__file__).with_name("dashboard-view.js")

# Logical CSS size and PNG pixel size. A4 PNG dimensions correspond to 300 dpi.
PAGE_FORMATS = {
    "web": None,
    "16:9": (1280, 720, 1920, 1080),
    "a4": (794, 1123, 2480, 3508),
    "a4-landscape": (1123, 794, 3508, 2480),
}


class JS(str):
    """Trusted JavaScript expression (function, formatter or renderItem), not data."""


def js(expression: str) -> JS:
    """Embed authored JavaScript without eval. Never pass user data as code."""
    if not isinstance(expression, str) or not expression.strip():
        raise ValueError("js() requires a non-empty JavaScript expression")
    return JS(expression)


def echarts(option, *, setup=None, data=None, extensions=()) -> dict:
    """Full Apache ECharts option; no series-type whitelist.

    Use js('function (params) {...}') for callbacks. Optional setup is a JS
    function(chart, echarts, data), called before setOption; it may return a
    cleanup function for listeners/timers. Inline assets in data, register maps
    in setup. Extensions are vendored bundle names: echarts-gl, echarts-stat.
    """
    spec = dict(type="echarts", option=option, setup=setup, data=data,
                extensions=list(extensions))
    check_spec("echarts", spec)
    return spec

__all__ = [
    "dashboard", "compose", "render", "chart", "kpi", "check_spec", "check_option",
    "line", "area", "bar", "hbar", "grouped_bar", "stacked_bar", "waterfall",
    "scatter", "heatmap", "pie", "donut", "radar", "gauge", "funnel",
    "boxplot", "histogram", "treemap", "sankey", "fmt",
    "lollipop", "dumbbell", "slope", "stacked_area", "range_area", "timeline",
    "calendar", "mosaic", "waffle", "violin",
    "echarts", "js", "eur", "num", "pct", "meter", "lint_composition",
]

# --------------------------------------------------------------------------
# Colour
# --------------------------------------------------------------------------
# Colours are emitted as TOKENS ("@series1", "@critical", …) and resolved in the
# browser to CSS custom properties, which the page defines twice — once for a
# light card, once for a dark one. Baking hex here cannot work: a palette stepped
# for a white card is wrong on a dark one, and the page does not know which it
# will be rendered on until it loads.
#
# The hex behind each token is the validated categorical palette from the dataviz
# reference — eight fixed hues in a fixed order, each mode stepped for its own
# surface. Both columns clear the colourblind-separation, normal-vision,
# lightness-band and chroma gates; the light column has three slots under 3:1
# contrast, which is why bar and pie marks carry direct labels.
#
# Rules that come with it, and that the builders below enforce:
#   - categorical hues are assigned in fixed order and NEVER cycled;
#   - magnitude uses one hue light->dark (`@seq*`), never a rainbow;
#   - status colours (@good/@critical) are reserved and never used as "series 4";
#   - text wears ink tokens, never the series colour.
ACCENT = "@series1"
MUTED = "@muted"
POSITIVE = "@good"
NEGATIVE = "@critical"
SURFACE = "@surface"
PALETTE = [f"@series{i}" for i in range(1, 9)]

# Resolved in the page as CSS variables. Keep in sync with references/palette.md.
_TOKENS = {
    "light": {
        "s": ["#2a78d6", "#eb6834", "#1baf7a", "#eda100",
              "#e87ba4", "#008300", "#4a3aa7", "#e34948"],
        "q": ["#cde2fb", "#9ec5f4", "#5598e7", "#2a78d6", "#184f95"],
        "good": "#0ca30c", "warning": "#fab219", "critical": "#d03b3b",
        "surface": "#fcfcfb", "ink": "#0b0b0b", "ink2": "#52514e",
        "muted": "#898781", "grid": "#e1e0d9", "base": "#c3c2b7",
    },
    "dark": {
        "s": ["#3987e5", "#d95926", "#199e70", "#c98500",
              "#d55181", "#008300", "#9085e9", "#e66767"],
        "q": ["#104281", "#1c5cab", "#2a78d6", "#5598e7", "#9ec5f4"],
        "good": "#0ca30c", "warning": "#fab219", "critical": "#d03b3b",
        "surface": "#1a1a19", "ink": "#ffffff", "ink2": "#c3c2b7",
        "muted": "#898781", "grid": "#2c2c2a", "base": "#383835",
    },
}

# --------------------------------------------------------------------------
# Brand
# --------------------------------------------------------------------------
# A brand (theme) replaces the neutral tokens with an identity: colours, a
# typeface embedded as a data URI (the preview CSP allows `font-src data:`) or
# the system stack, and a logo placed in a composition with `{{brand:logo}}`.
# Series order leads with the brand hues, then one warm contrast hue so a
# highlighted category never has to borrow a status colour. Each theme's files
# live in brand/<theme>/.
#
# Composed pages use the deployment's theme (active_brand): the app sends its
# branding profile (TALOS_BRAND, brand.json "dashboard_theme") to the sandbox,
# which passes it on as TALOS_DASHBOARD_THEME. A profile without a theme here
# gets "talos".
BRAND_DIR = Path(__file__).with_name("brand")
BRANDS = {
    "talos": {
        "font": None,
        "logo": "talos/logo.svg",
        "tokens": _TOKENS,
        "page": {
            "light": {"bg": "#f9f9f7", "card": "#fcfcfb", "fg": "#0b0b0b", "muted": "#52514e",
                      "line": "#e1e0d9", "up": "#006300", "down": "#d03b3b",
                      "brand-blue": "#2a78d6", "brand-petrol": "#184f95", "brand-deep": "#184f95",
                      "brand-tint": "#e8f1fc", "brand-grey": "#f1f0ec", "brand-rule": "#c3c2b7",
                      "logo-ink": "#0b0b0b", "logo-accent": "#2a78d6"},
            "dark": {"bg": "#0d0d0d", "card": "#1a1a19", "fg": "#ffffff", "muted": "#c3c2b7",
                     "line": "#2c2c2a", "up": "#0ca30c", "down": "#e66767",
                     "brand-blue": "#3987e5", "brand-petrol": "#104281", "brand-deep": "#9ec5f4",
                     "brand-tint": "#102a4a", "brand-grey": "#1f1f1d", "brand-rule": "#383835",
                     "logo-ink": "#ffffff", "logo-accent": "#3987e5"},
        },
    },
    "macs": {
        "font": ("Encode Sans", "macs/encode-sans-latin-wght.woff2"),
        "logo": "macs/logo.svg",
        "tokens": {
            "light": {
                "s": ["#0785c0", "#2b4553", "#86bfe0", "#d9822b",
                      "#2e8b78", "#8a97a3", "#a34a5b", "#1f4e79"],
                "q": ["#e7f2f9", "#aed5ec", "#5aaedb", "#0785c0", "#0b4f75"],
                "good": "#1d7f5f", "warning": "#d9a21b", "critical": "#c0392b",
                "surface": "#ffffff", "ink": "#1f2a33", "ink2": "#3f4a56",
                "muted": "#7a8691", "grid": "#e4eaef", "base": "#aec3ce",
            },
            "dark": {
                "s": ["#2a9fd8", "#c9d6df", "#5f86a0", "#e89a4a",
                      "#48b39e", "#8a97a3", "#c9727f", "#9ccbea"],
                "q": ["#0b3a55", "#0f5d87", "#1a86bf", "#5ab4e3", "#aed8f0"],
                "good": "#3fb68b", "warning": "#e5b53a", "critical": "#e0645a",
                "surface": "#1b1d22", "ink": "#f2f5f7", "ink2": "#c9d3db",
                "muted": "#8a97a3", "grid": "#2a2e35", "base": "#3c4750",
            },
        },
        # Page roles from the slide master: white canvas, blue headlines,
        # petrol text, pale blue/grey panels with a left accent bar, and the
        # petrol-to-blue band along the bottom edge.
        "page": {
            "light": {"bg": "#ffffff", "card": "#f2f8fc", "fg": "#1f3a4d", "muted": "#5a6672",
                      "line": "#dbe3ea", "up": "#1d7f5f", "down": "#c0392b",
                      "brand-blue": "#0785c0", "brand-petrol": "#2b4553", "brand-deep": "#1f4e79",
                      "brand-tint": "#e7f2f9", "brand-grey": "#f3f5f7", "brand-rule": "#aec3ce",
                      "logo-ink": "#333337", "logo-accent": "#3d87cb"},
            "dark": {"bg": "#17181c", "card": "#1f2226", "fg": "#f2f5f7", "muted": "#a9b6c1",
                     "line": "#2e333a", "up": "#3fb68b", "down": "#e0645a",
                     "brand-blue": "#0785c0", "brand-petrol": "#12303d", "brand-deep": "#9ccbea",
                     "brand-tint": "#12303d", "brand-grey": "#1f2226", "brand-rule": "#3c4750",
                     "logo-ink": "#ffffff", "logo-accent": "#2a9fd8"},
        },
    },
}


def active_brand() -> str:
    """The deployment's dashboard theme: TALOS_DASHBOARD_THEME (set by the
    sandbox from the app's branding profile) or TALOS_BRAND, if a theme of that
    name exists, else the neutral "talos"."""
    for var in ("TALOS_DASHBOARD_THEME", "TALOS_BRAND"):
        name = (os.environ.get(var) or "").strip().lower()
        if name in BRANDS:
            return name
    return "talos"


def _resolve_brand(brand: str | None) -> str | None:
    return active_brand() if brand == "auto" else brand


def brand_logo(brand: str = "auto") -> str:
    """Inline SVG logo for a brand ("auto" = the deployment's); size it with CSS
    on `.brand-logo`."""
    brand = _resolve_brand(brand)
    if brand not in BRANDS:
        raise ValueError(f"Unknown brand {brand!r}; use {list(BRANDS)}")
    svg = (BRAND_DIR / BRANDS[brand]["logo"]).read_text(encoding="utf-8")
    return svg.replace("<svg ", '<svg class="brand-logo" ', 1)


def _de(value: float, decimals: int) -> str:
    """1234567.8 → "1.234.567,8" (German grouping and decimal comma)."""
    return f"{value:,.{decimals}f}".replace(",", "\0").replace(".", ",").replace("\0", ".")


def eur(value: float, *, compact: bool = True) -> str:
    """German euro amount for layout HTML: 41781151.9 → "41,8 Mio. €" (compact)
    or "41.781.152 €". Use it for every KPI and table figure."""
    v = float(value)
    if compact:
        for size, unit in ((1e9, "Mrd."), (1e6, "Mio."), (1e3, "Tsd.")):
            if abs(v) >= size:
                return f"{_de(v / size, 1)} {unit} €"
    return f"{_de(v, 0 if abs(v) >= 100 else 2)} €"


def num(value: float, decimals: int = 0) -> str:
    """German number: 12037 → "12.037"."""
    return _de(float(value), decimals)


def pct(value: float, decimals: int = 1, *, signed: bool = False) -> str:
    """Percent value (already ×100) → "62,1 %"; signed=True → "+4,1 %"."""
    text = _de(float(value), decimals) + " %"
    return ("+" + text) if signed and float(value) > 0 else text


def meter(share: float) -> str:
    """Inline bar for table cells; `share` in percent, clamped to 0–100 so a bar
    can never run out of its cell."""
    width = max(0.0, min(100.0, float(share)))
    return f'<span class="td-meter" aria-hidden="true"><i style="width:{width:.1f}%"></i></span>'


def fmt(*, unit: str = "", decimals: int | None = None, compact: bool = False,
        percent: bool = False) -> dict:
    """A number format for an axis, a data label and the tooltip at once.

    `compact` is `Intl` compact notation, which is locale-dependent and not a
    thousands suffix: German has no short form below a million, so 412.000 stays
    412.000 while 4.100.000 becomes "4,1 Mio.".
    """
    out: dict[str, Any] = {}
    if unit:
        out["unit"] = unit
    if decimals is not None:
        out["decimals"] = int(decimals)
    if compact:
        out["compact"] = True
    if percent:
        out["percent"] = True
    return out


# --------------------------------------------------------------------------
# Validation
# --------------------------------------------------------------------------
_TYPES = {
    "line", "area", "bar", "hbar", "grouped_bar", "stacked_bar", "waterfall",
    "scatter", "heatmap", "pie", "donut", "radar", "gauge", "funnel",
    "boxplot", "histogram", "treemap", "sankey",
    "lollipop", "dumbbell", "slope", "stacked_area", "range_area", "timeline",
    "calendar", "mosaic", "waffle", "violin",
}

# Keys any spec may carry, on top of the ones its own type defines. Unknown keys
# are rejected rather than ignored: a misspelled option that silently does
# nothing is a chart that looks configured and is not.
_COMMON = {"type", "x", "y", "legend", "value_format", "note"}

_OWN = {
    "line": {"categories", "series", "smooth", "area_first", "rolling"},
    "area": {"categories", "values", "name"},
    "bar": {"categories", "values", "name", "highlight", "label"},
    "hbar": {"categories", "values", "name"},
    "grouped_bar": {"categories", "series"},
    "stacked_bar": {"categories", "series", "percent"},
    "waterfall": {"bars"},
    "scatter": {"points", "sizes", "labels", "name", "trend"},
    "heatmap": {"x_labels", "y_labels", "cells", "unit", "low", "high"},
    "pie": {"labels", "values", "name"},
    "donut": {"labels", "values", "name"},
    "radar": {"indicators", "series", "maxes"},
    "gauge": {"value", "target", "unit", "name"},
    "funnel": {"stages", "values", "name"},
    "boxplot": {"categories", "groups"},
    "histogram": {"bins"},
    "treemap": {"nodes", "name"},
    "sankey": {"nodes", "links"},
    "lollipop": {"categories", "values"},
    "dumbbell": {"categories", "series"},
    "slope": {"labels", "before", "after", "before_name", "after_name"},
    "stacked_area": {"categories", "series", "percent", "stream"},
    "range_area": {"categories", "low", "high", "line"},
    "timeline": {"tasks"},
    "calendar": {"days", "unit", "low", "high"},
    "mosaic": {"cells", "y_order"},
    "waffle": {"labels", "values", "unit"},
    "violin": {"categories", "groups"},
}

_AXIS_KEYS = {"label", "format", "ticks", "rotate", "min", "max", "min_gap"}


def check_spec(cid: str, spec: Mapping[str, Any]) -> None:
    """Fail loudly in Python rather than silently in the browser.

    Every failure mode below has the same shape: the page still renders, the
    card still has a title, and the chart inside it is empty or wrong. That is
    the one class of bug the reader cannot detect and the author does not see
    without opening the page — so it is worth an exception here.
    """
    kind = spec.get("type")
    if kind == "echarts":
        unknown = set(spec) - {"type", "option", "setup", "data", "extensions"}
        if unknown:
            raise ValueError(f"{cid}: unknown ECharts wrapper fields: {sorted(unknown)}")
        if not isinstance(spec.get("option"), (Mapping, JS)):
            raise ValueError(f"{cid}: option must be a dict or td.js expression")
        if spec.get("setup") is not None and not isinstance(spec["setup"], JS):
            raise ValueError(f"{cid}: setup must be a td.js function expression")
        if not isinstance(spec.get("extensions", []), (list, tuple)) or any(
            name not in {"echarts-gl", "echarts-stat"} for name in spec.get("extensions", [])
        ):
            raise ValueError(f"{cid}: available extensions: echarts-gl, echarts-stat")
        _js(spec)  # reject non-JSON data and non-finite numbers before writing
        return
    if kind not in _TYPES:
        raise ValueError(
            f"{cid}: unknown chart type {kind!r}. Use one of: {', '.join(sorted(_TYPES))}"
        )
    allowed = _COMMON | _OWN[kind]
    unknown = set(spec) - allowed
    if unknown:
        raise ValueError(
            f"{cid}: unknown option(s) {sorted(unknown)} for a {kind} chart. "
            f"Accepted: {sorted(allowed)}. A spec is data, not an escape hatch — "
            f"anything past this list has to change in the runtime."
        )
    for axis in ("x", "y"):
        conf = spec.get(axis)
        if conf is None:
            continue
        if not isinstance(conf, Mapping):
            raise ValueError(f"{cid}: {axis!r} must be a mapping like {{'label': 'Mio. €'}}")
        bad = set(conf) - _AXIS_KEYS
        if bad:
            raise ValueError(f"{cid}: unknown {axis}-axis key(s) {sorted(bad)}; accepted {sorted(_AXIS_KEYS)}")

    cats = spec.get("categories")
    for s in spec.get("series") or []:
        _check_numeric(cid, s.get("name"), s.get("data"))
        if cats is not None and len(s.get("data") or []) != len(cats):
            raise ValueError(
                f"{cid}: series {s.get('name')!r} has {len(s.get('data') or [])} points but "
                f"there are {len(cats)} categories. Pad with None — a short series plots "
                f"against the FIRST categories, it does not align to the right."
            )
    if "values" in spec:
        _check_numeric(cid, spec.get("name") or kind, spec["values"])
        if cats is not None and len(spec["values"]) != len(cats):
            raise ValueError(
                f"{cid}: {len(spec['values'])} values for {len(cats)} categories."
            )
    for band in ("low", "high", "line"):
        if cats is not None and isinstance(spec.get(band), list) \
                and len(spec[band]) != len(cats):
            raise ValueError(
                f"{cid}: {band!r} has {len(spec[band])} values for {len(cats)} categories."
            )
    if kind == "range_area":
        for i, (lo, hi) in enumerate(zip(spec["low"], spec["high"])):
            if lo is not None and hi is not None and hi < lo:
                raise ValueError(
                    f"{cid}: range_area low > high at index {i} ({lo} > {hi}). The band "
                    f"would be drawn inside out — the arguments are (low, high)."
                )


# The old name. The scaffold used to emit ECharts option dicts and the check ran
# over those; keeping the alias means a half-remembered call still works.
check_option = check_spec


def _check_numeric(cid: str, name: Any, data: Any) -> None:
    """Reject string values in a numeric series.

    A chart drawn from `["Umsatz", "DB1"]` is empty, and a silently empty chart
    is the single hardest failure to notice. It happens when a mapping is
    iterated where a flat sequence was expected (iterating a dict or a DataFrame
    yields its KEYS), so the values become column names.
    """
    if not isinstance(data, (list, tuple)):
        return
    for v in data:
        if isinstance(v, str):
            raise ValueError(
                f"{cid}: series {name!r} has the string {v!r} where a number belongs. "
                f"This usually means a dict or DataFrame was iterated instead of its "
                f"values (that yields the KEYS) — pass the list of numbers, e.g. "
                f"list(df['Umsatz']) or data['values']."
            )


def _pad(values: Sequence[Any], n: int) -> list[Any]:
    out = list(values)
    return out + [None] * (n - len(out)) if len(out) < n else out


def _num(values: Sequence[Any]) -> list[Any]:
    """Coerce to plain floats, keeping None. numpy scalars and Decimals do not
    survive `json.dumps` intact, and a Decimal that lands in the page as a
    string draws nothing."""
    out = []
    for v in values:
        if v is None or (isinstance(v, float) and math.isnan(v)):
            out.append(None)
        elif isinstance(v, str):
            out.append(v)  # left for _check_numeric to reject with a real message
        else:
            out.append(float(v))
    return out


def _flat(values: Any, *, who: str) -> list[Any]:
    """Coerce a one-series argument to a flat list.

    A mapping here is the commonest call-site mistake — `bar(names, {"Marge": xs})`
    is a grouped_bar call. Unwrap the single-series case rather than silently
    iterating the keys; refuse the ambiguous one.
    """
    if isinstance(values, Mapping):
        if len(values) == 1:
            return list(next(iter(values.values())))
        raise TypeError(
            f"{who}() takes one flat sequence of numbers, but got a mapping with "
            f"{len(values)} series ({', '.join(map(str, values))}). Use grouped_bar() "
            f"or stacked_bar() for several series."
        )
    return list(values)


def _series_map(series: Any, n: int) -> list[dict]:
    """Accept {"name": [...]} or [{"name": .., "data": [..]}, ...]."""
    if isinstance(series, Mapping):
        built = [{"name": str(k), "data": list(v)} for k, v in series.items()]
    else:
        built = [{"name": str(s["name"]), "data": list(s.get("data") or [])} for s in series]
    for s in built:
        s["data"] = _num(_pad(s["data"], n))
    return built


def _axis(label: str = "", **rest) -> dict:
    out = {k: v for k, v in rest.items() if v not in (None, "")}
    if label:
        out["label"] = label
    return out


# --------------------------------------------------------------------------
# Chart catalog
# --------------------------------------------------------------------------
# Each builder returns a plain spec dict — edit it in place before handing it to
# `chart()`. They exist so that reaching for a heatmap, a sankey or a waterfall
# costs the same as reaching for a bar chart; a dashboard of three bar charts is
# a sign the alternatives were expensive, not that bars were right.
#
#   question shape                      -> builder
#   change over time                    -> line / area
#   one series over time, emphasised    -> area
#   compare categories                  -> bar (few) / hbar (many or long labels)
#   compare categories across groups    -> grouped_bar
#   composition over time               -> stacked_bar
#   what drove the change               -> waterfall
#   relationship between two measures   -> scatter
#   two categorical dims + a measure    -> heatmap
#   composition, one moment, <=5 parts  -> pie / donut
#   several metrics, few entities       -> radar
#   one ratio against a target          -> gauge
#   stage-by-stage drop-off             -> funnel
#   spread and outliers                 -> boxplot / histogram
#   hierarchy of parts                  -> treemap
#   flow between stages                 -> sankey


def line(categories, series, *, y_name="", x_name="", smooth=True,
         area_first=False, rolling=None, value_format=None):
    """Trend over an ordered axis. `series` is {"name": [values]}.

    `rolling=7` adds a moving average over each series and fades the raw line
    behind it — the right answer for noisy daily data, where the raw line is
    unreadable and a smoothed line alone hides how noisy it was.
    """
    cats = [str(c) for c in categories]
    spec = {
        "type": "line",
        "categories": cats,
        "series": _series_map(series, len(cats)),
        "x": _axis(x_name),
        "y": _axis(y_name, format=value_format),
        "smooth": bool(smooth),
        "area_first": bool(area_first),
    }
    if rolling:
        spec["rolling"] = int(rolling)
    return spec


def area(categories, name, values, *, y_name="", x_name="", value_format=None):
    """One emphasised series over time, with a soft fill."""
    cats = [str(c) for c in categories]
    return {
        "type": "area",
        "categories": cats,
        "name": str(name),
        "values": _num(_pad(_flat(values, who="area"), len(cats))),
        "x": _axis(x_name),
        "y": _axis(y_name, format=value_format),
    }


def bar(categories, values, *, name="", y_name="", x_name="", sort=False,
        highlight=None, label=True, value_format=None):
    """Compare a measure across categories. `highlight` is an index or category
    name to accent while the rest recede to muted."""
    cats, vals = [str(c) for c in categories], _num(_flat(values, who="bar"))
    if sort:
        pairs = sorted(zip(cats, vals), key=lambda p: (p[1] is None, -(p[1] or 0)))
        cats, vals = [p[0] for p in pairs], [p[1] for p in pairs]
    return {
        "type": "bar",
        "categories": cats,
        "values": vals,
        "name": str(name),
        "highlight": str(highlight) if isinstance(highlight, str) else highlight,
        "label": bool(label),
        "x": _axis(x_name),
        "y": _axis(y_name, format=value_format),
    }


def hbar(categories, values, *, name="", x_name="", top=None, value_format=None):
    """Ranking with many or long labels — horizontal, largest at the top."""
    pairs = sorted(zip([str(c) for c in categories], _num(_flat(values, who="hbar"))),
                   key=lambda p: (p[1] is None, -(p[1] or 0)))
    if top:
        pairs = pairs[:top]
    return {
        "type": "hbar",
        # The band axis runs top-to-bottom, so the largest value has to be the
        # first entry of the domain for the ranking to read downward.
        "categories": [p[0] for p in pairs],
        "values": [p[1] for p in pairs],
        "name": str(name),
        "x": _axis(x_name, format=value_format),
        "y": _axis(),
    }


def grouped_bar(categories, series, *, y_name="", x_name="", sort=False,
                value_format=None):
    """Same measure across categories, split into side-by-side groups.
    `sort=True` orders the categories by the first series, descending."""
    cats = [str(c) for c in categories]
    built = _series_map(series, len(cats))
    if sort and built:
        first = built[0]["data"]
        order = sorted(range(len(cats)), key=lambda i: (first[i] is None, -(first[i] or 0)))
        cats = [cats[i] for i in order]
        for s in built:
            s["data"] = [s["data"][i] for i in order]
    return {
        "type": "grouped_bar",
        "categories": cats,
        "series": built,
        "x": _axis(x_name),
        "y": _axis(y_name, format=value_format),
    }


def stacked_bar(categories, series, *, y_name="", x_name="", percent=False,
                value_format=None):
    """Composition over time. `percent=True` normalises each column to 100%."""
    cats = [str(c) for c in categories]
    built = _series_map(series, len(cats))
    if percent:
        totals = [sum((s["data"][i] or 0) for s in built) for i in range(len(cats))]
        for s in built:
            s["data"] = [
                None if v is None else (100.0 * v / totals[i] if totals[i] else 0.0)
                for i, v in enumerate(s["data"])
            ]
    return {
        "type": "stacked_bar",
        "categories": cats,
        "series": built,
        "percent": bool(percent),
        "x": _axis(x_name),
        # Percent mode owns the axis: the ticks already carry "%", so a "%"
        # axis title would say it twice, and the domain is pinned to 0–100 so
        # every column is read against the same whole.
        "y": _axis("" if percent else y_name,
                   format=fmt(percent=True) if percent else value_format,
                   min=0 if percent else None, max=100 if percent else None),
    }


def waterfall(labels, deltas, *, start=0.0, y_name="", total_label="Gesamt",
              value_format=None):
    """What drove the change between two numbers: signed contributions plus a
    closing total. Far more informative than the bar chart it usually loses to."""
    bars = []
    running = float(start)
    if start:
        bars.append({"label": "Start", "y1": 0.0, "y2": running,
                     "delta": running, "role": "total"})
    for label, d in zip(labels, deltas):
        d = float(d or 0)
        bars.append({
            "label": str(label),
            "y1": running,
            "y2": running + d,
            "delta": d,
            "role": "rise" if d >= 0 else "fall",
        })
        running += d
    bars.append({"label": str(total_label), "y1": 0.0, "y2": running,
                 "delta": running, "role": "total"})
    return {
        "type": "waterfall",
        "bars": bars,
        "x": _axis(),
        "y": _axis(y_name, format=value_format),
    }


def scatter(points, *, x_name="", y_name="", name="", sizes=None, labels=None,
            trend=False):
    """Relationship between two measures. `points` is [(x, y), ...].

    `sizes=` turns it into a bubble chart (a third measure per point).
    `trend=True` overlays a least-squares fit with a 95 % band — say so in the
    card `note=` when you do: a fit line is a claim, not a measurement.
    """
    return {
        "type": "scatter",
        "points": [[float(x), float(y)] for x, y in points],
        "sizes": [float(s) for s in sizes] if sizes is not None else None,
        "labels": [str(v) for v in labels] if labels is not None else None,
        "name": str(name),
        "trend": bool(trend),
        "x": _axis(x_name),
        "y": _axis(y_name),
    }


def heatmap(x_labels, y_labels, values, *, unit="", low=None, high=None,
            value_format=None):
    """Two categorical dimensions against one measure.
    `values` is a 2-D list indexed [y][x], or a list of (xi, yi, v) triples."""
    xs = [str(v) for v in x_labels]
    ys = [str(v) for v in y_labels]
    values = list(values)
    rows, cols = len(ys), len(xs)
    # Matrix or triples? Shape decides, not the width of the first row: a 2-D
    # grid that happens to be three columns wide used to be read as a list of
    # (x, y, v) triples and drew three cells out of six.
    is_matrix = (len(values) == rows
                 and all(isinstance(r, (list, tuple)) and len(r) == cols for r in values))
    if is_matrix:
        cells = [[xi, yi, None if v is None else float(v)]
                 for yi, row in enumerate(values) for xi, v in enumerate(row)]
    else:
        cells = [[int(a), int(b), None if c is None else float(c)] for a, b, c in values]
    return {
        "type": "heatmap",
        "x_labels": xs,
        "y_labels": ys,
        "cells": cells,
        "unit": unit,
        "low": low,
        "high": high,
        "value_format": value_format,
    }


def pie(labels, values, *, inner=False, name="", value_format=None):
    """Composition at one moment. Keep it to <=5 slices; past that a bar wins."""
    vals = _num(_flat(values, who="pie"))
    if len(vals) > 6:
        raise ValueError(
            f"pie(): {len(vals)} slices. A pie stops being readable past ~5 — use "
            f"hbar() for a ranking, or fold the tail into 'Sonstige'."
        )
    if any(v is not None and v < 0 for v in vals):
        raise ValueError("pie(): negative values have no share of a whole. Use bar().")
    return {
        "type": "donut" if inner else "pie",
        "labels": [str(v) for v in labels],
        "values": vals,
        "name": str(name),
        "value_format": value_format,
    }


def donut(labels, values, **kw):
    return pie(labels, values, inner=True, **kw)


def radar(indicators, series, *, maxes=None):
    """Several metrics compared across a few entities.
    `indicators` are metric names; `series` is {"entity": [values]}."""
    names = [str(v) for v in indicators]
    built = _series_map(series, len(names))
    if maxes is None:
        # Each axis is scaled by its own maximum. A radar over raw units puts
        # millimetres and millions on the same radius and draws a spike that
        # means nothing.
        maxes = [
            max((s["data"][i] or 0) for s in built) * 1.15 or 1
            for i in range(len(names))
        ]
    return {
        "type": "radar",
        "indicators": names,
        "series": built,
        "maxes": [float(m) or 1.0 for m in maxes],
    }


def gauge(value, *, name="", target=100, unit="%", value_format=None):
    """One ratio against a target. A KPI tile is usually better — use this when
    the distance to the target is the point."""
    return {
        "type": "gauge",
        "value": float(value),
        "target": float(target),
        "unit": unit,
        "name": str(name),
        "value_format": value_format,
    }


def funnel(stages, values, *, name="", value_format=None):
    """Stage-by-stage drop-off (pipeline, conversion)."""
    return {
        "type": "funnel",
        "stages": [str(v) for v in stages],
        "values": _num(_flat(values, who="funnel")),
        "name": str(name),
        "value_format": value_format,
    }


def boxplot(categories, groups, *, y_name="", value_format=None):
    """Spread and outliers per category. `groups` is a list of raw value lists —
    never summarise a distribution to a mean and hide the shape. Quartiles,
    Tukey fences and outliers are computed in the browser from these raw
    observations, so the box on the page and the numbers in the frame cannot
    drift apart."""
    return {
        "type": "boxplot",
        "categories": [str(c) for c in categories],
        "groups": [[float(v) for v in raw if v is not None] for raw in groups],
        "x": _axis(),
        "y": _axis(y_name, format=value_format),
    }


def histogram(values, *, bins=20, y_name="Anzahl", x_name=""):
    """Shape of a single distribution."""
    vals = sorted(float(v) for v in values if v is not None)
    if not vals:
        raise ValueError("histogram(): no finite values to bin.")
    lo, hi = vals[0], vals[-1]
    if hi == lo:
        hi = lo + 1
    width = (hi - lo) / bins
    counts = [0] * bins
    for v in vals:
        counts[min(int((v - lo) / width), bins - 1)] += 1
    return {
        "type": "histogram",
        "bins": [[lo + i * width, lo + (i + 1) * width, counts[i]] for i in range(bins)],
        "x": _axis(x_name),
        "y": _axis(y_name),
    }


def lollipop(categories, values, *, x_name="", top=None, value_format=None):
    """A ranking with more categories than bars can carry. Same baseline and the
    same endpoint, a fraction of the ink — reach for it past ~15 rows, where
    stacked bars turn the card into a solid block."""
    spec = hbar(categories, values, x_name=x_name, top=top, value_format=value_format)
    spec["type"] = "lollipop"
    del spec["name"]
    return spec


def dumbbell(categories, series, *, x_name="", sort=True, value_format=None):
    """Two values per category with the GAP as the subject: Ist vs. Plan, 2024
    vs. 2025, vorher vs. nachher. `series` is exactly two {"name": [values]}."""
    cats = [str(c) for c in categories]
    built = _series_map(series, len(cats))
    if len(built) != 2:
        raise ValueError(
            f"dumbbell() compares exactly two values per category, got {len(built)} "
            f"series. Use grouped_bar() for three or more."
        )
    if sort:
        # Ordered by the gap, so the categories that moved most are together at
        # one end — otherwise the reader hunts for them.
        gaps = [abs((built[1]["data"][i] or 0) - (built[0]["data"][i] or 0))
                for i in range(len(cats))]
        order = sorted(range(len(cats)), key=lambda i: -gaps[i])
        cats = [cats[i] for i in order]
        for s in built:
            s["data"] = [s["data"][i] for i in order]
    return {
        "type": "dumbbell",
        "categories": cats,
        "series": built,
        "x": _axis(x_name, format=value_format),
        "y": _axis(),
    }


def slope(labels, before, after, *, before_name="Vorher", after_name="Nachher",
          value_format=None):
    """Level and rank change between exactly two moments. Crossing lines are the
    point — it answers "who overtook whom", which two bar charts side by side
    make the reader work out for themselves."""
    names = [str(v) for v in labels]
    a, b = _num(list(before)), _num(list(after))
    if not (len(a) == len(b) == len(names)):
        raise ValueError(
            f"slope(): {len(names)} labels, {len(a)} before and {len(b)} after values."
        )
    return {
        "type": "slope",
        "labels": names,
        "before": a,
        "after": b,
        "before_name": str(before_name),
        "after_name": str(after_name),
        "y": _axis(format=value_format),
    }


def stacked_area(categories, series, *, y_name="", x_name="", percent=False,
                 stream=False, value_format=None):
    """Composition over a continuous axis. `stacked_bar` is the discrete twin —
    use this one when the x axis is time and the shape of the change matters
    more than any single period. `stream=True` drops the shared baseline for
    readable band thicknesses; only do that when no band's level has to be read
    off the axis."""
    cats = [str(c) for c in categories]
    return {
        "type": "stacked_area",
        "categories": cats,
        "series": _series_map(series, len(cats)),
        "percent": bool(percent),
        "stream": bool(stream),
        "x": _axis(x_name),
        "y": _axis("" if percent else y_name,
                   format=fmt(percent=True) if percent else value_format),
    }


def range_area(categories, low, high, *, line=None, y_name="", x_name="",
               value_format=None):
    """A band between two bounds: forecast ranges, min/max, confidence, best and
    worst case. **This is the honest way to draw a projection** — a single line
    into the future claims a precision the model does not have."""
    cats = [str(c) for c in categories]
    spec = {
        "type": "range_area",
        "categories": cats,
        "low": _num(_pad(_flat(low, who="range_area"), len(cats))),
        "high": _num(_pad(_flat(high, who="range_area"), len(cats))),
        "x": _axis(x_name),
        "y": _axis(y_name, format=value_format),
    }
    if line is not None:
        spec["line"] = _num(_pad(_flat(line, who="range_area"), len(cats)))
    return spec


def timeline(tasks, *, legend=True):
    """Phases, projects or bookings on a real date axis (a Gantt without the
    dependency arrows). `tasks` is [{"label": .., "start": "2026-01-01",
    "end": "2026-03-15", "group": ..}] — ISO dates, `group` optional and used
    only for colour."""
    built = []
    for t in tasks:
        start, end = str(t["start"]), str(t["end"])
        if end < start:
            raise ValueError(
                f"timeline(): {t.get('label')!r} ends {end} before it starts {start}. "
                f"A zero-or-negative interval draws nothing."
            )
        built.append({"label": str(t["label"]), "start": start, "end": end,
                      "group": str(t.get("group") or t["label"])})
    return {"type": "timeline", "tasks": built, "legend": bool(legend)}


def calendar(dates, values, *, unit="", low=None, high=None, value_format=None):
    """Daily activity over weeks or a year — tickets, Umsatz, Fehler pro Tag.
    Weekday-vs-week layout, so weekly rhythms and quiet periods show up as
    stripes. `dates` are ISO "YYYY-MM-DD" strings."""
    import datetime as _dt

    vals = _num(_flat(values, who="calendar"))
    if len(vals) != len(list(dates)):
        raise ValueError("calendar(): one value per date, please.")
    days = []
    for iso, v in zip(dates, vals):
        d = _dt.date.fromisoformat(str(iso))
        year, week, weekday = d.isocalendar()
        # The week key carries the year so a multi-year range does not fold
        # week 3 of 2025 onto week 3 of 2026; the label shown is the month, so
        # the reader gets a calendar rather than week numbers.
        days.append([f"{year}-{week:02d}", weekday - 1, v, d.isoformat()])
    return {
        "type": "calendar",
        "days": days,
        "unit": unit,
        "low": low,
        "high": high,
        "value_format": value_format,
    }


def mosaic(cells, *, y_order=None, value_format=None):
    """Marimekko: column WIDTH is each segment's size, segment HEIGHT is its
    share. One rectangle's area is its absolute contribution — exactly what a
    100 %-stacked bar throws away. Reach for it when "big share of a small
    segment" must not look like "big".

    `cells` is [(segment, part, value), ...]."""
    built = [[str(a), str(b), float(v)] for a, b, v in cells]
    parts = []
    for _, b, _v in built:
        if b not in parts:
            parts.append(b)
    return {
        "type": "mosaic",
        "cells": built,
        "y_order": [str(p) for p in (y_order or parts)],
        "value_format": value_format,
    }


def waffle(labels, values, *, unit=1, value_format=None):
    """Part-to-whole in countable squares. Better than a pie whenever the
    quantity is a count of things (Mitarbeiter, Störungen, Aufträge): the reader
    sees "roughly one in five" without estimating an angle. `unit` is the value
    one square stands for."""
    return {
        "type": "waffle",
        "labels": [str(v) for v in labels],
        "values": _num(_flat(values, who="waffle")),
        "unit": float(unit),
        "value_format": value_format,
    }


def violin(categories, groups, *, y_name="", value_format=None):
    """The shape of a distribution, not just its quartiles — bimodality, a long
    tail, a pile-up at zero. `boxplot` is the safer default; use this when the
    *form* of the spread is the finding. Same input: raw observations."""
    spec = boxplot(categories, groups, y_name=y_name, value_format=value_format)
    spec["type"] = "violin"
    return spec


def treemap(nodes, *, name=""):
    """Hierarchy of parts. `nodes` is [{"path": "Konzern/Nord/Handel",
    "name": "Handel", "value": 42}, ...] — one row per LEAF, with the full
    slash-separated path. Parents are imputed and their value is the sum of
    their children, so passing a parent row as well double-counts it."""
    built = []
    for n in nodes:
        path = str(n["path"] if "path" in n else n["name"])
        built.append({
            "path": path,
            "name": str(n.get("name") or path.rsplit("/", 1)[-1]),
            "value": float(n["value"]),
        })
    return {"type": "treemap", "nodes": built, "name": str(name)}


def sankey(nodes, links):
    """Flow between stages. `nodes` is ["A", "B", ...] or [{"id": .., "label": ..}];
    `links` is [(source, target, value), ...]."""
    built_nodes = []
    for n in nodes:
        if isinstance(n, Mapping):
            nid = str(n.get("id") or n.get("name"))
            built_nodes.append({"id": nid, "label": str(n.get("label") or nid)})
        else:
            built_nodes.append({"id": str(n), "label": str(n)})
    known = {n["id"] for n in built_nodes}
    built_links = []
    for link in links:
        if isinstance(link, Mapping):
            src, dst, val = link["source"], link["target"], link["value"]
        else:
            src, dst, val = link
        for end in (src, dst):
            if str(end) not in known:
                raise ValueError(
                    f"sankey(): link endpoint {end!r} is not one of the nodes "
                    f"({', '.join(sorted(known))}). The layout throws on an unknown "
                    f"endpoint and the card would be blank."
                )
        built_links.append({"source": str(src), "target": str(dst), "value": float(val)})
    return {"type": "sankey", "nodes": built_nodes, "links": built_links}


# --------------------------------------------------------------------------
# Page assembly
# --------------------------------------------------------------------------
def chart(cid: str, title: str, spec: Mapping[str, Any], *, span: int = 1,
          height: int | None = 340, note: str = "") -> dict:
    """Chart definition. height=None lets a custom layout's CSS size ECharts."""
    return {"id": cid, "title": title, "spec": dict(spec),
            "span": span, "height": height, "note": note}


def kpi(label: str, value: Any, delta: str = "", tone: str = "") -> dict:
    """One headline number. `tone` is "up" | "down" | "" and only colours the
    delta — direction is not goodness, so set it deliberately."""
    return {"label": label, "value": value, "delta": delta, "tone": tone}


def _css(brand: str | None = None, legacy: bool = True) -> str:
    """The page stylesheet, including every colour token the charts resolve
    against.

    Card surfaces and ink are the same tokens the marks use, so the palette that
    passed contrast against a `#fcfcfb` card on paper passes against the card on
    the page. Dark tokens apply only under `data-theme="dark"` (see _CSS_TEMPLATE).
    """
    spec = BRANDS[brand] if brand else None
    tokens = spec["tokens"] if spec else _TOKENS

    def block(mode: str) -> str:
        t = tokens[mode]
        parts = [f"--td-s{i + 1}:{c}" for i, c in enumerate(t["s"])]
        parts += [f"--td-q{i + 1}:{c}" for i, c in enumerate(t["q"])]
        parts += [f"--td-{k}:{t[k]}" for k in
                  ("good", "warning", "critical", "surface", "ink", "ink2",
                   "muted", "grid", "base")]
        return ";".join(parts)

    if spec:
        light_page, dark_page = (";".join(f"--{k}:{v}" for k, v in spec["page"][m].items())
                                 for m in ("light", "dark"))
        family, font_file = spec["font"] or (None, None)
        stack = (f'"{family}",' if family else "") + 'system-ui,"Segoe UI",Roboto,sans-serif'
        light_page += f";--td-brand:{brand};--td-font:{stack}"
    else:
        light_page = "--bg:#f9f9f7;--card:#fcfcfb;--fg:#0b0b0b;--muted:#52514e;--line:#e1e0d9;--up:#006300;--down:#d03b3b"
        dark_page = "--bg:#0d0d0d;--card:#1a1a19;--fg:#ffffff;--muted:#c3c2b7;--line:#2c2c2a;--up:#0ca30c;--down:#d03b3b"
    # A plain template with named placeholders rather than an f-string: CSS is
    # nothing but braces, and every one of them would need doubling.
    out = ((_CSS_TEMPLATE + (_LEGACY_CSS if legacy else ""))
           .replace("__LIGHT__", light_page + ";--radius:14px;" + block("light"))
           .replace("__DARK__", dark_page + ";" + block("dark")))
    if spec:
        if font_file:
            font = base64.b64encode((BRAND_DIR / font_file).read_bytes()).decode("ascii")
            out = (f'@font-face{{font-family:"{family}";font-weight:100 900;font-display:block;'
                   f'src:url(data:font/woff2;base64,{font}) format("woff2")}}\n' + out)
        out = (out
               + "body,#td-artboard{font-family:var(--td-font)}"
               # Readable defaults: body copy 14px/400, emphasis 600. Very thin
               # or heavy cuts of a variable font smear on screens and in PNGs.
               "#td-artboard{font-size:14px;line-height:1.5;font-weight:400;color:var(--fg);"
               "-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}"
               "#td-artboard b,#td-artboard strong{font-weight:600}"
               # ECharts writes tooltip values inline at weight 900.
               "#td-artboard .chart [style*='font-weight:900']{font-weight:600!important}"
               ".brand-logo{display:block;height:44px;width:auto}"
               ".brand-logo .brand-logo-ink{fill:var(--logo-ink)}"
               ".brand-logo .brand-logo-accent{fill:var(--logo-accent)}\n")
    return out


# Light unless the host says otherwise: the Talos preview sets data-theme to the
# app's theme, while a downloaded file opened on its own always renders light —
# the OS colour scheme is deliberately not consulted.
_CSS_TEMPLATE = """
:root{__LIGHT__}
:root[data-theme="dark"]{__DARK__}
*{box-sizing:border-box}
body{margin:0;padding:24px;background:var(--bg);color:var(--fg);
font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.chart{width:100%}
.chart-error{color:var(--down);font-size:.85rem;padding:12px;white-space:pre-wrap}
"""

# Styles of the automatic header/KPI/card layout. A composed page (layout_html)
# never gets them: generic selectors like `header`, `h1`, `.sub` or `.kpi` would
# otherwise restyle the authored markup that happens to use the same names.
_LEGACY_CSS = """
header{max-width:1400px;margin:0 auto 20px}
h1{margin:0 0 4px;font-size:1.6rem;letter-spacing:-.01em}
.sub{color:var(--muted);font-size:.92rem}
.wrap{max-width:1400px;margin:0 auto}
.kpis{display:grid;gap:14px;margin-bottom:18px;
grid-template-columns:repeat(auto-fit,minmax(190px,1fr))}
.kpi{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);
padding:16px 18px;display:flex;flex-direction:column;gap:4px}
.kpi-label{color:var(--muted);font-size:.8rem;text-transform:uppercase;letter-spacing:.04em}
.kpi-value{font-size:1.7rem;font-weight:600;letter-spacing:-.02em;color:var(--fg)}
.kpi-delta{font-size:.85rem;color:var(--muted)}
.kpi-delta.up{color:var(--up)}.kpi-delta.down{color:var(--down)}
.grid{display:grid;gap:16px;grid-template-columns:repeat(2,minmax(0,1fr))}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);
padding:16px 18px 12px;min-width:0}
.card.span2{grid-column:1/-1}
.card h2{margin:0 0 2px;font-size:1rem;font-weight:600}
.card .note{color:var(--muted);font-size:.82rem;margin:0 0 8px}
footer{max-width:1400px;margin:22px auto 0;color:var(--muted);font-size:.82rem}
@media(max-width:900px){.grid{grid-template-columns:1fr}.card.span2{grid-column:auto}
body{padding:14px}}
"""


_VIEW_CSS = """
#td-stage{margin:0 auto;position:relative}
#td-artboard{background:var(--bg);padding:32px;position:relative;transform-origin:top left;container:artboard/inline-size}
#td-artboard .chart{position:relative}
#td-artboard [hidden]{display:none!important}
#td-artboard :where(div,span,i,b,em,strong,img,svg,figure){max-width:100%}
#td-artboard [data-filter-set]{cursor:pointer}
#td-artboard [data-filter-set]:hover,#td-artboard [data-filter-set][aria-pressed="true"]{background:var(--brand-tint,var(--card))}
#td-artboard [data-filter-set]:focus-visible{outline:2px solid var(--brand-blue,currentColor);outline-offset:-2px}
#td-artboard .td-meter{display:block;height:6px;border-radius:3px;background:var(--line);overflow:hidden}
#td-artboard .td-meter>i{display:block;height:100%;border-radius:3px;background:var(--td-s1)}
body[data-page-format="web"]{padding:0}
body[data-page-format="web"] #td-artboard{padding:clamp(12px,3vw,32px)}
body[data-page-format]:not([data-page-format="web"]) #td-artboard{overflow:hidden}
body[data-page-format]:not([data-page-format="web"]) #td-stage{overflow:hidden}
body[data-page-format]:not([data-page-format="web"]) .grid{grid-template-columns:repeat(2,minmax(0,1fr))}
body[data-page-format="web"] #td-stage{max-width:1464px}
@media print{body{padding:0!important}#td-stage{width:auto!important;height:auto!important}
#td-artboard{transform:none!important;box-shadow:none!important}}
"""


def _esc(text: Any) -> str:
    return html_lib.escape(str(text), quote=True)


def _js(value: Any) -> str:
    """Serialize data and explicit JS expressions without eval or string revival."""
    if isinstance(value, JS):
        return "(" + str(value).replace("</", "<\\/") + ")"
    if isinstance(value, Mapping):
        if any(not isinstance(k, str) for k in value):
            raise TypeError("Chart object keys must be strings")
        return "{" + ",".join(_js(k) + ":" + _js(v) for k, v in value.items()) + "}"
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(_js(v) for v in value) + "]"
    return json.dumps(value, ensure_ascii=False, allow_nan=False).replace("</", "<\\/")


def render(title: str, charts: Sequence[Mapping[str, Any]],
           kpis: Sequence[Mapping[str, Any]] = (), *,
           subtitle: str = "", footer: str = "", lang: str = "de",
           locale: str = "de-DE", page_format: str = "web",
           layout_html: str | None = None, css: str = "",
           download_png: bool = False, brand: str | None = None) -> str:
    """Build the complete self-contained HTML page."""
    brand = _resolve_brand(brand)
    page_format = page_format.lower()
    if brand is not None and brand not in BRANDS:
        raise ValueError(f"Unknown brand {brand!r}; use {list(BRANDS)} or None")
    if page_format not in PAGE_FORMATS:
        raise ValueError(f"Unknown page_format {page_format!r}; use {list(PAGE_FORMATS)}")
    ids = [c["id"] for c in charts]
    if len(ids) != len(set(ids)) or any(not re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]*", cid) for cid in ids):
        raise ValueError("Chart IDs must be distinct, start with a letter and use letters/digits/_/-")
    for c in charts:
        check_spec(c["id"], c["spec"])
        if c.get("height", 340) is None and (layout_html is None or c["spec"]["type"] != "echarts"):
            raise ValueError("height=None requires an ECharts chart in layout_html")

    enhanced = download_png or layout_html is not None or page_format != "web"
    if layout_html is not None and "{{brand:logo}}" in layout_html:
        if brand is None:
            raise ValueError("{{brand:logo}} needs a brand; pass brand=...")
        # An <img src="{{brand:logo}}"> would put SVG markup inside an attribute
        # and show a broken image: the placeholder is the whole element.
        layout_html = re.sub(r"<img\b[^>]*\{\{brand:logo\}\}[^>]*>", "{{brand:logo}}", layout_html)
        layout_html = layout_html.replace("{{brand:logo}}", brand_logo(brand))
    if layout_html is not None:
        slots = re.findall(r"\{\{chart:([^}]+)\}\}", layout_html)
        if sorted(slots) != sorted(ids):
            # Name the exact mismatch: a bare "every id exactly once" sent a
            # model into a dozen rounds of printing and diffing lists itself.
            missing = [i for i in ids if i not in slots]
            unknown = sorted({s for s in slots if s not in ids})
            twice = sorted({s for s in slots if slots.count(s) > 1})
            details = "; ".join(part for part in (
                f"missing in layout_html: {', '.join('{{chart:' + m + '}}' for m in missing)}" if missing else "",
                f"no chart with this id: {', '.join(unknown)}" if unknown else "",
                f"placed more than once: {', '.join(twice)}" if twice else "",
            ) if part)
            raise ValueError("layout_html must include every {{chart:id}} exactly once, with no unknown IDs. "
                             + details + ". Check f-string braces: inside f\"\"\"…\"\"\" write {{{{chart:id}}}}.")

    bundles = []
    if any(c["spec"]["type"] != "echarts" for c in charts):
        bundles.append(BUNDLE)
    if any(c["spec"]["type"] == "echarts" for c in charts):
        bundles.append(ECHARTS_BUNDLE)
        extensions = {name for c in charts for name in c["spec"].get("extensions", [])}
        bundles.extend(VENDOR / (name + ".min.js") for name in sorted(extensions))
        bundles.append(ECHARTS_ADAPTER)
    if download_png:
        bundles.append(VENDOR / "html-to-image.js")
    if enhanced:
        bundles.append(DASHBOARD_VIEW)
    for bundle in bundles:
        if not bundle.is_file():
            raise FileNotFoundError(f"{bundle} is missing. Rebuild the sandbox image; "
                                    "dashboard runtimes must be vendored offline.")
    runtime = "\n;\n".join(p.read_text(encoding="utf-8").replace("</", "<\\/") for p in bundles)

    tiles = "".join(
        f'<div class="kpi"><span class="kpi-label">{_esc(k["label"])}</span>'
        f'<span class="kpi-value">{_esc(k["value"])}</span>'
        f'<span class="kpi-delta {_esc(k.get("tone", ""))}">{_esc(k.get("delta", ""))}</span></div>'
        for k in kpis
    )
    cards = "".join(
        f'<section class="card{" span2" if c.get("span", 1) > 1 else ""}">'
        f'<h2>{_esc(c["title"])}</h2>'
        + (f'<p class="note">{_esc(c["note"])}</p>' if c.get("note") else "")
        + f'<div class="chart" id="{_esc(c["id"])}"></div></section>'
        for c in charts
    )
    if layout_html is not None:
        by_id = {c["id"]: c for c in charts}

        def slot(match):
            c = by_id[match[1]]
            return f'<div class="chart" id="{c["id"]}" aria-label="{_esc(c["title"])}"></div>'

        body = re.sub(r"\{\{chart:([^}]+)\}\}", slot, layout_html)
    else:
        body = (f'<header><h1>{_esc(title)}</h1>'
                + (f'<div class="sub">{_esc(subtitle)}</div>' if subtitle else "")
                + '</header><div class="wrap">'
                + (f'<div class="kpis">{tiles}</div>' if tiles else "")
                + f'<div class="grid">{cards}</div></div>'
                + (f'<footer>{_esc(footer)}</footer>' if footer else ""))
    if enhanced:
        body = '<div id="td-stage"><main id="td-artboard">' + body + '</main></div>'
    specs = _js([
        {"id": c["id"], "title": c["title"], "height": c.get("height", 340),
         "spec": c["spec"]}
        for c in charts
    ])

    parts = {
        "__LANG__": _esc(lang),
        "__TITLE__": _esc(title),
        "__CSS__": _css(brand, legacy=layout_html is None) + (_VIEW_CSS if enhanced else "") + "\n" + css,
        "__RUNTIME__": runtime,
        "__SUB__": f'<div class="sub">{_esc(subtitle)}</div>' if subtitle else "",
        "__KPIS__": f'<div class="kpis">{tiles}</div>' if tiles else "",
        "__CARDS__": cards,
        "__FOOTER__": f"<footer>{_esc(footer)}</footer>" if footer else "",
        "__SPECS__": specs,
        "__LOCALE__": _js(locale),
        "__BODY__": body,
        "__VIEW_INIT__": ("TalosDashboard.init(" + _js({"format": page_format,
                          "size": PAGE_FORMATS[page_format], "title": title}) + ");" if enhanced else ""),
    }
    html = _PAGE_TEMPLATE
    # The runtime goes in last and its own text is never scanned for markers:
    # 200 KB of minified JS will contain almost anything, and a placeholder that
    # matched inside it would corrupt the library.
    for marker in ("__LANG__", "__TITLE__", "__CSS__", "__SUB__", "__KPIS__",
                   "__CARDS__", "__FOOTER__", "__SPECS__", "__LOCALE__",
                   "__BODY__", "__VIEW_INIT__", "__RUNTIME__"):
        html = html.replace(marker, parts[marker])
    return html


# Braces belong to JavaScript here, not to Python: a template plus replacements
# keeps the script readable and removes a whole class of escaping mistake.
_PAGE_TEMPLATE = """<!DOCTYPE html>
<html lang="__LANG__"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>__TITLE__</title>
<style>__CSS__</style>
<script>__RUNTIME__</script>
</head><body>
__BODY__
<script>
__VIEW_INIT__
// Fail loudly if the runtime didn't survive being inlined. A blank dashboard
// with a clean console is the hardest version of this to debug.
const specs = __SPECS__;
const legacy = specs.filter(c => c.spec.type !== 'echarts');
const native = specs.filter(c => c.spec.type === 'echarts');
if ((legacy.length && typeof TalosCharts === 'undefined') ||
    (native.length && typeof TalosECharts === 'undefined')) {
  document.body.insertAdjacentHTML('afterbegin',
    '<p style="background:#fee;color:#900;padding:1rem">The chart runtime did not load: '
    + 'window.TalosCharts is ' + typeof TalosCharts + '. It must be inlined verbatim.</p>');
} else {
  // Each chart is mounted inside its own try/catch: one bad spec must leave a
  // message in its own card and let every later chart draw. The DOM host owns
  // resizing from here — it measures the container and follows it, and falls
  // back to a deterministic width while the card is still hidden, which is
  // where a preview panel starts.
  window.TALOS_CHARTS = Object.assign({},
    legacy.length ? TalosCharts.mountAll(legacy, {locale: __LOCALE__}) : {},
    native.length ? TalosECharts.mountAll(native, {locale: __LOCALE__}) : {});
}
</script>
</body></html>"""


def dashboard(path: str, title: str, charts: Sequence[Mapping[str, Any]],
              kpis: Sequence[Mapping[str, Any]] = (), *,
              subtitle: str = "", footer: str = "", lang: str = "de",
              locale: str = "de-DE", page_format: str = "web",
              layout_html: str | None = None, css: str = "",
              download_png: bool = False, brand: str | None = None,
              **unsupported) -> str:
    """Render and write the page. Returns the path written."""
    if "theme" in unsupported:
        raise ValueError(
            "dashboard(theme=…) is gone with the ECharts scaffold. The palette is "
            "the validated categorical one and is no longer swappable per page; "
            "accent a single category with bar(highlight=…) instead."
        )
    if unsupported:
        raise TypeError(f"dashboard() got unexpected keyword(s) {sorted(unsupported)}")
    html = render(title, charts, kpis, subtitle=subtitle, footer=footer,
                  lang=lang, locale=locale, page_format=page_format,
                  layout_html=layout_html, css=css, download_png=download_png,
                  brand=brand)
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(html, encoding="utf-8")
    return str(out)


# --------------------------------------------------------------------------
# Design lint for composed, branded pages
# --------------------------------------------------------------------------
# The skill text asks for theme colours, readable type and container queries;
# generated pages kept ignoring it (white cards on a dark page, 10px labels,
# "{c:,.0f}" formatters ECharts prints literally). These are checked instead.
_COLOR_LITERAL = re.compile(r"#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(|\b(?:white|black)\b")
_COLOR_VALUE = re.compile(r"^(?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?)\(.*\)|white|black)$", re.I)
_SHADOW_PROPS = {"box-shadow", "text-shadow", "filter"}
_COLOR_PROPS = re.compile(r"^(?:color|background(?:-color|-image)?|border(?:-[a-z]+)*|outline(?:-color)?|fill|stroke|"
                          r"accent-color|caret-color|text-decoration-color|column-rule(?:-color)?)$")
_DECL = re.compile(r"([a-zA-Z-]+)\s*:\s*([^;{}]+)")
_PY_FORMAT = re.compile(r"\{[a-zA-Z@]+:[^}]*\}")
_RAW_NUMBER = re.compile(r"\{(?:c|value)\}")
_MAX_ISSUES = 15


def _lint_declarations(where: str, text: str, issues: list) -> None:
    for prop, value in _DECL.findall(re.sub(r"/\*.*?\*/", "", text, flags=re.S)):
        prop, value = prop.lower(), value.strip()
        if prop not in _SHADOW_PROPS and _COLOR_PROPS.match(prop) and _COLOR_LITERAL.search(value):
            issues.append(f"{where}: `{prop}: {value}` — fixed colour; use a variable such as "
                          "var(--td-surface), var(--fg), var(--muted), var(--line), var(--brand-blue)")
        if prop == "font-size":
            px = re.match(r"([\d.]+)px", value)
            rem = re.match(r"([\d.]+)r?em", value)
            if (px and float(px.group(1)) < 12) or (rem and float(rem.group(1)) < 0.75):
                issues.append(f"{where}: `font-size: {value}` — below 12px is not readable")
        if prop == "font-weight":
            v = value.lower()
            if v in ("bold", "bolder", "lighter") or (v.isdigit() and not 400 <= int(v) <= 600):
                issues.append(f"{where}: `font-weight: {value}` — use 400, 500 or 600")


def _lint_option(path: str, node: Any, issues: list, key: str = "") -> None:
    if isinstance(node, JS):
        return
    if isinstance(node, str):
        # Whole-string match only: data such as "Black Friday" or "#1 Kunde" is not a colour.
        if _COLOR_VALUE.match(node.strip()):
            issues.append(f"{path}: `{node}` — fixed colour; leave it to the theme or use a token "
                          "like \"@s1\", \"@s2\", \"@s1/30\" (30 % opacity), \"@muted\"")
        if key in ("formatter", "valueFormatter"):
            if _PY_FORMAT.search(node):
                issues.append(f"{path}: `{node}` — Python-style format; ECharts prints it literally. "
                              "Use \"@eurCompact\", \"@eur\", \"@num\", \"@pct\" or \"{b}: @eurCompact\"")
            elif _RAW_NUMBER.search(node) and re.search(r"€|EUR|Mio|Tsd|%", node):
                issues.append(f"{path}: `{node}` — prints the raw number; use \"@eurCompact\", \"@eur\" or \"@pct\"")
        return
    if isinstance(node, Mapping):
        for k, v in node.items():
            if k == "grid" and isinstance(v, Mapping):
                for side in ("left", "right"):
                    if isinstance(v.get(side), (int, float)) and v[side] > 48:
                        issues.append(f"{path}.grid.{side}: {v[side]} — fixed margin breaks narrow "
                                      "tiles; keep ≤ 48 and let ECharts fit the labels")
            _lint_option(f"{path}.{k}", v, issues, str(k))
    elif isinstance(node, (list, tuple)):
        for i, v in enumerate(node[:50]):
            _lint_option(f"{path}[{i}]", v, issues, key)


# Wording that reads as machine-written. Sources: Wikipedia "Signs of AI
# writing" and German blacklists (e.g. lillikoisser.at/ki-texte-erkennen).
# Kept to terms that practically never belong in a controlling dashboard.
_AI_PHRASES = [
    "nahtlos", "ganzheitlich", "maßgeschneidert", "facettenreich", "essenziell", "essentiell",
    "bahnbrechend", "beispiellos", "bemerkenswert", "zukunftsorientiert", "revolutionieren",
    "revolutionär", "eintauchen", "unterstreicht", "unterstreichen", "entfesseln", "vorantreiben",
    "volle potenzial", "volles potenzial", "nächste level", "entscheidende rolle", "spielt eine rolle",
    "es ist wichtig zu beachten", "wichtiger denn je", "in der heutigen", "auf einen blick",
    "game-changer", "gamechanger", "delve", "crucial", "pivotal", "seamless", "leverage",
    "unlock", "tapestry", "testament to", "landscape",
]
# Up to three trailing letters so German inflections match too ("ganzheitlicher").
_AI_PHRASE_RE = re.compile(r"(?<!\w)(" + "|".join(re.escape(p) for p in _AI_PHRASES) + r")\w{0,3}(?!\w)", re.I)
_EMOJI_RE = re.compile("[\U0001F300-\U0001FAFF☀-⛿✀-➿⭐✅❌]")


def _context(text: str, start: int, end: int) -> str:
    """The words around a finding, so the author can search for them directly
    instead of printing the layout to find where the problem is."""
    snippet = re.sub(r"\s+", " ", text[max(0, start - 30):end + 30]).strip()
    return f" in \"…{snippet}…\""


def _lint_wording(text: str, layout_html: str, issues: list) -> None:
    for m in re.finditer("—", text):
        issues.append("layout_html: em dash (—)" + _context(text, m.start(), m.end())
                      + " reads machine-written; use a full stop, comma or colon")
    for m in re.finditer(r"\w\s–\s\w", text):
        issues.append("layout_html: spaced en dash ( – )" + _context(text, m.start(), m.end())
                      + " used as punctuation; use a full stop or comma, keep – only for ranges like Jan–Dez")
    seen_phrases: set = set()
    for m in _AI_PHRASE_RE.finditer(text):
        phrase = m.group(1).lower()
        if phrase in seen_phrases:
            continue
        seen_phrases.add(phrase)
        issues.append(f"layout_html: \"{phrase}\"" + _context(text, m.start(), m.end())
                      + " is a stock AI phrase; say the concrete fact with its number")
    if re.search(r"\bnicht nur\b.{0,80}\bsondern auch\b", text, re.I | re.S):
        issues.append("layout_html: \"nicht nur … sondern auch\" — formulaic contrast; state both facts plainly")
    if _EMOJI_RE.search(text):
        issues.append("layout_html: emoji — not in a business dashboard")
    if len(re.findall(r"<li\b[^>]*>\s*<(b|strong)\b[^>]*>[^<]{1,80}:\s*</\1>", layout_html, re.I)) >= 2:
        issues.append("layout_html: list items starting with a bold label and colon (\"<b>Thema:</b> …\") — "
                      "typical generated pattern; write each point as one sentence that starts with the finding")


def lint_composition(layout_html: str, css: str,
                     charts: Sequence[Mapping[str, Any]]) -> list[str]:
    """Design problems that break dark mode, narrow previews or readability."""
    issues: list[str] = []
    for block in re.findall(r"\{([^{}]*)\}", re.sub(r"/\*.*?\*/", "", css, flags=re.S)):
        _lint_declarations("css", block, issues)
    for m in re.finditer(r"@media[^{]*\((?:max|min)-width", css):
        issues.append("css: `@media (…-width)` — the preview panel is narrower than the window; "
                      "use `@container artboard (max-width: …)`")
    for prop, value in re.findall(r"(--(?:bg|fg|muted|line|card|up|down|radius|td-[a-z0-9-]+|brand-[a-z-]+|logo-[a-z]+))\s*:\s*([^;{}]+)", css):
        issues.append(f"css: `{prop}: {value.strip()}` — redefines a theme variable and breaks the "
                      "other mode; use the variables as they are")
    for style in re.findall(r"style\s*=\s*\"([^\"]*)\"", layout_html):
        _lint_declarations("layout_html style=", style, issues)
        for width in re.findall(r"width\s*:\s*([\d.]+)%", style):
            if float(width) > 100:
                issues.append(f"layout_html style=: `width: {width}%` — over 100 % runs out of its "
                              "cell; use td.meter(share)")
    text = re.sub(r"<[^>]+>", " ", re.sub(r"<(script|style)\b.*?</\1>", " ", layout_html, flags=re.S | re.I))
    # A dot followed by 1–2 digits is an English decimal ("62.1%"); German
    # thousands groups ("33.500 €") always have three.
    # "K €" goes first: tried second, the decimal branch claims "20748.5 K" and
    # the report never names the unit.
    for m in re.finditer(r"\b\d+(?:[.,]\d+)?\s?K\s?€|\b\d+\.\d{1,2}(?!\d)\s?(?:%|Mio\b|Mrd\b|Tsd\b|K\b|€)", text):
        issues.append(f"layout_html: `{m.group(0).strip()}` — not German number format; "
                      "use td.eur(v), td.pct(v), td.num(v) (e.g. \"20,7 Mio. €\", \"62,1 %\")")
    _lint_wording(text, layout_html, issues)
    for token in sorted(set(re.findall(r"\{\{(?!chart:|brand:logo\}\})[^}]*\}\}", layout_html))):
        issues.append(f"layout_html: `{token}` — no template engine runs on the page; put the finished "
                      "value in, e.g. f\"{td.eur(236240409)}\"")
    if re.search(r"grid-template-columns\s*:\s*repeat\(\s*1[0-2]\b", css):
        issues.append("css: 12-column grid — tiles without an explicit span collapse to 1/12 width; use "
                      "`repeat(auto-fit, minmax(min(100%, 360px), 1fr))` and `grid-column: 1 / -1` for wide tiles")
    for c in charts:
        option = (c.get("spec") or {}).get("option")
        series = option.get("series") if isinstance(option, Mapping) else None
        for s in series if isinstance(series, (list, tuple)) else ([series] if isinstance(series, Mapping) else []):
            if isinstance(s, Mapping) and s.get("type") == "pie" and isinstance(s.get("data"), (list, tuple)) \
                    and len(s["data"]) > 6:
                issues.append(f"chart '{c.get('id')}': pie with {len(s['data'])} slices — unreadable; show the "
                              "top 5 plus \"Sonstige\", or use a sorted horizontal bar chart")
    legacy = [c.get("id") for c in charts if (c.get("spec") or {}).get("type") not in (None, "echarts")]
    if legacy:
        issues.append(f"charts {legacy}: legacy td.bar/td.hbar/td.donut builders — they ignore formats, "
                      "tokens and filters; build them with td.echarts(option)")
    interactive = "data-filter-set" in layout_html or any(
        isinstance((c.get("spec") or {}).get("option"), Mapping)
        and isinstance(c["spec"]["option"].get("talos"), Mapping)
        and c["spec"]["option"]["talos"].get("emit")
        for c in charts)
    if len(charts) >= 2 and not interactive:
        issues.append("no filter — with several charts, let at least one chart or table filter the page: "
                      "\"talos\": {\"emit\": field} on a chart and/or data-filter-set rows, with dependent "
                      "views (\"talos\": {\"filter\": …}) or data-filter elements")
    insights = re.search(r"<(\w+)[^>]*class=\"[^\"]*\binsights\b[^\"]*\"[^>]*>(.*?)</\1>", layout_html, re.S)
    if not insights or len(re.findall(r"<li\b", insights.group(2))) < 3:
        issues.append("layout_html: missing insights — add an element with class=\"insights\" holding "
                      "3–4 <li> findings or recommendations drawn from the data (concentration risk, "
                      "outliers, trend breaks, what to check next)")
    for c in charts:
        spec = c.get("spec") or {}
        if spec.get("type") == "echarts":
            _lint_option(f"chart '{c.get('id')}'", spec.get("option"), issues)
    seen: list[str] = []
    for issue in issues:
        if issue not in seen:
            seen.append(issue)
    return seen[:_MAX_ISSUES]


def compose(path: str, title: str, charts: Sequence[Mapping[str, Any]], *,
            layout_html: str, css: str, page_format: str = "web",
            lang: str = "de", locale: str = "de-DE",
            brand: str | None = "auto") -> str:
    """Dashboard v2 entrypoint: authored composition required, no tile fallback.

    PNG rendering is exposed to Talos; the artifact contains no download UI.
    The legacy dashboard() entrypoint retains its automatic card layout.
    Pages carry the deployment's theme (palette, typeface, `{{brand:logo}}`;
    see active_brand) unless `brand=None` is passed for a plain page.
    """
    brand = _resolve_brand(brand)
    if not layout_html.strip() or not css.strip():
        raise ValueError("compose() needs an authored layout_html and css; design the page first")
    if brand:
        issues = lint_composition(layout_html, css, charts)
        if issues:
            raise ValueError(
                "compose() rejected the design — it would break in dark mode, in the narrow "
                "preview or be hard to read. Fix every point and call compose again (rules and example: SKILL.md of dashboard-v2):\n- "
                + "\n- ".join(issues)
            )
    return dashboard(path, title, charts, layout_html=layout_html, css=css,
                     page_format=page_format, lang=lang, locale=locale, download_png=True,
                     brand=brand)
