"""AutoTS time series forecasts as an MCP connector (Customize -> Connectors).

Not the `autots-mcp` server that ships with AutoTS, which does not run as it is:
its tools declare an output schema they never fill, so current MCP versions
reject every result, and it prints to stdout, the protocol's own channel.

This server runs in the app container, not the sandbox, so it offers less on
purpose. Data comes in only as text in the call: no file paths, URLs or live
sources, which would read the app's disk and network past the web guards. CSV
output is left out because it writes files. Nothing lists or clears the cache,
which all users share; a result is reached only by its random id.

Forecasts always run a model search. The upstream `forecast_fast` skips it and was
far off on a daily series of a year (mean error 838 where repeating the last week
gives 3.9). `forecast_explainable` and `detect_features` failed on the same data
with errors from inside AutoTS. `forecast_event_risk` reads a plain threshold as a
quantile, which a model would get wrong. So only these two tools are offered.
"""

import asyncio
import csv
import io
import json
import os
import sys

# Set before the imports below read them: this shares the app's CPUs and memory.
os.environ.setdefault("OMP_NUM_THREADS", "2")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "2")
os.environ.setdefault("AUTOTS_MCP_CACHE_MAX", "20")

import matplotlib  # noqa: E402

matplotlib.use("Agg")

import holidays  # noqa: E402
import numpy as np  # noqa: E402
import pandas as pd  # noqa: E402
from autots import AutoTS  # noqa: E402
from autots.mcp.cache import cache_object, get_cached_object  # noqa: E402
from autots.mcp.core import run_tool  # noqa: E402
from mcp.server import Server  # noqa: E402
from mcp.server.stdio import stdio_server  # noqa: E402
from mcp.types import ImageContent, TextContent, Tool  # noqa: E402

MAX_TEXT_CHARS = 2_000_000
MAX_FORECAST_LENGTH = 366
N_JOBS = int(os.environ.get("AUTOTS_N_JOBS", "2"))

QUALITY = {
    "quick": {"model_list": "superfast", "max_generations": 2, "num_validations": 1},
    "thorough": {"model_list": "fast", "max_generations": 4, "num_validations": 2},
}

TOOLS = [
    Tool(
        name="forecast",
        description=(
            "Forecast time series with an automatic model search and return the values with "
            "upper and lower bounds. Pass the data as CSV text, or the data_id of an earlier "
            "forecast to run the same data again. Takes seconds on quality quick, about a "
            "minute or more on thorough. For external drivers use regressor_text, keeping "
            "only targets in text. Calendar and holiday features can be generated locally. "
            "Resend drivers and calendar options with data_id for each scenario. "
            "Use backtest to compare accuracy on unseen history."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "text": {
                    "type": "string",
                    "maxLength": MAX_TEXT_CHARS,
                    "description": "CSV or TSV text with a date column and one column per series.",
                },
                "data_id": {"type": "string", "description": "From an earlier forecast."},
                "data_format": {"type": "string", "enum": ["auto", "wide", "long"]},
                "forecast_length": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": MAX_FORECAST_LENGTH,
                    "description": (
                        "How many periods to forecast, at most two thirds of the periods "
                        "the data has. Without it, a quarter of the history, up to 30."
                    ),
                },
                "quality": {"type": "string", "enum": list(QUALITY), "default": "quick"},
                "regressor_text": {
                    "type": "string",
                    "maxLength": MAX_TEXT_CHARS,
                    "description": (
                        "Wide CSV/TSV with ISO date first, then numeric drivers (e.g. price,promo). "
                        "One row per historical AND forecast date. Use only values known at "
                        "forecast time or explicit scenario assumptions. Never include targets."
                    ),
                },
                "scenario_text": {
                    "type": "string",
                    "maxLength": MAX_TEXT_CHARS,
                    "description": (
                        "Optional second plan for the same fitted model. Same columns as "
                        "regressor_text but ONLY forecast dates, with alternative driver values. "
                        "Returns scenario forecast, bounds and a separate plot prediction_id."
                    ),
                },
                "calendar": {
                    "type": "boolean",
                    "default": False,
                    "description": "Generate weekday, weekend, month and month boundary features.",
                },
                "holiday_country": {
                    "type": "string",
                    "pattern": "^[A-Z]{2}$",
                    "description": "Generate a public holiday indicator, e.g. DE, AT or CH.",
                },
                "holiday_subdiv": {
                    "type": "string",
                    "maxLength": 16,
                    "description": "Optional subdivision, e.g. BW or BY for DE.",
                },
                "no_negatives": {
                    "type": "boolean",
                    "default": False,
                    "description": "Clip negative forecasts to zero, e.g. for demand.",
                },
                "backtest": {
                    "type": "boolean",
                    "default": False,
                    "description": (
                        "Hold out the last forecast_length periods, score against actuals "
                        "and a last-value baseline. With drivers also refit the same candidate "
                        "families without drivers. Slower. Supply only historically knowable drivers."
                    ),
                },
                "prediction_interval": {
                    "type": "number",
                    "minimum": 0.5,
                    "maximum": 0.99,
                    "default": 0.9,
                    "description": "Share of outcomes the bounds should cover.",
                },
            },
            "additionalProperties": False,
        },
    ),
    Tool(
        name="plot_forecast",
        description=(
            "Draw a forecast with its history and bounds as an image. The chat shows the "
            "image to the user; you get only a note that it was shown, not the picture."
        ),
        inputSchema={
            "type": "object",
            "properties": {
                "prediction_id": {"type": "string", "description": "From forecast."},
                "include_history": {"type": "boolean", "default": True},
                "series": {"type": "array", "items": {"type": "string"}},
            },
            "required": ["prediction_id"],
            "additionalProperties": False,
        },
    ),
]
_BY_NAME = {t.name: t for t in TOOLS}

app = Server("autots")

# One computation at a time: this process shares the app's memory, and pyplot is
# not thread safe. It runs in a thread, so a waiting call doesn't stall the protocol.
_compute = asyncio.Lock()


def check_arguments(name, arguments):
    """Refuse what the schema doesn't offer, whatever the client validated."""
    tool = _BY_NAME.get(name)
    if tool is None:
        raise ValueError(f"Unknown tool: {name}. Available: {', '.join(_BY_NAME)}")
    arguments = arguments or {}
    unknown = set(arguments) - set(tool.inputSchema["properties"])
    if unknown:
        raise ValueError(f"{name} does not take: {', '.join(sorted(unknown))}")
    for value in arguments.values():
        if isinstance(value, str) and len(value) > MAX_TEXT_CHARS:
            raise ValueError(f"Text is over the limit of {MAX_TEXT_CHARS} characters.")
    return arguments


def search_params(arguments):
    """The AutoTS settings of a forecast. Only these reach the AutoTS constructor."""
    quality = arguments.get("quality", "quick")
    if quality not in QUALITY:
        raise ValueError(f"quality must be one of: {', '.join(QUALITY)}")
    return {
        **QUALITY[quality],
        "prediction_interval": arguments.get("prediction_interval", 0.9),
        "ensemble": None,
        "no_negatives": arguments.get("no_negatives", False),
        "verbose": 0,
        "n_jobs": N_JOBS,
    }


# AutoTS 1.0.4 draws the next generation of its model search with pandas `sample`,
# whose weights pandas 3 refuses once enough models are tried ("Weighted sampling
# cannot be achieved with replace=False"). On a short series with quality thorough
# that happens every time; the search then runs again without new generations.
_SAMPLING_ERROR = "Weighted sampling cannot be achieved"


def history_length(data_id):
    """Periods in the loaded data: smart_load keeps it wide, one row per date."""
    return len(get_cached_object(data_id, "data")["object"])


MIN_HISTORY = 3  # AutoTS can't tell the frequency from fewer dates.


def longest_forecast(rows):
    """The most periods AutoTS forecasts from `rows` of history: two thirds.

    It holds the forecast length back as a test set and wants half as much again
    to train on. Measured with 3, 6 and 12 rows on both presets (2026-11-19).
    """
    return rows * 2 // 3


def forecast_length(arguments, rows):
    """The periods asked for, or a quarter of the history up to 30.

    A fixed 30 forecast two and a half years from 12 months of data and broke
    the model search. A length past the limit used to come back as AutoTS's own
    "forecast_length is too large for training data", which names settings this
    tool doesn't offer; a model then ran AutoTS itself and got nowhere.
    """
    if rows < MIN_HISTORY:
        raise ValueError(
            f"The data has {rows} periods and a forecast needs at least {MIN_HISTORY}. "
            "Tell the user the history is too short to forecast from."
        )
    limit = longest_forecast(rows)
    length = arguments.get("forecast_length")
    if length is None:
        return max(1, min(30, rows // 4))
    if length > limit:
        raise ValueError(
            f"forecast_length {length} is too long for {rows} periods of history, "
            f"which carry at most {limit}. Forecast at most {limit} periods or pass more "
            f"history, and tell the user that the data is too short for {length}."
        )
    return length


def _read_drivers(raw, index, targets):
    raw = raw.strip()
    sep = "\t" if "\t" in raw.partition("\n")[0] else ","
    rows = csv.reader(io.StringIO(raw), delimiter=sep)
    header = [s.strip() for s in next(rows, [])]
    if not 2 <= len(header) <= 65 or not all(header) or len(set(header)) != len(header):
        raise ValueError("Expected a date and 1-64 uniquely named numeric drivers.")
    if set(header[1:]).intersection(targets):
        raise ValueError("Keep targets out of regressor_text.")
    if any(s.startswith("cal_") for s in header[1:]):
        raise ValueError("Driver prefix cal_ is reserved for calendar features.")
    values = []
    for row in rows:
        if not row:
            continue
        if len(row) != len(header) or len(values) >= len(index):
            raise ValueError("Expected one complete regressor row per required date.")
        values.append(row)
    frame = pd.DataFrame(values, columns=header)
    frame.index = pd.DatetimeIndex(pd.to_datetime(frame.pop(header[0]), format="ISO8601"))
    if frame.index.has_duplicates or frame.index.hasnans:
        raise ValueError("Missing or duplicate regressor dates.")
    missing = index.difference(frame.index)
    if len(missing):
        raise ValueError(f"Missing regressor values for {len(missing)} dates, first {missing[0]}.")
    features = frame.reindex(index).apply(pd.to_numeric, errors="coerce").astype(float)
    if not np.isfinite(features.to_numpy()).all():
        raise ValueError("All regressor values must be finite numbers, without gaps.")
    return features


def _scenario(arguments, drivers, length):
    if "scenario_text" not in arguments:
        return None
    if "regressor_text" not in arguments:
        raise ValueError("scenario_text requires regressor_text.")
    future = drivers.iloc[-length:].copy()
    plan = _read_drivers(arguments["scenario_text"], future.index, [])
    if set(plan.columns) != {c for c in future.columns if not c.startswith("cal_")}:
        raise ValueError("Scenario columns must match regressor_text.")
    future[plan.columns] = plan
    return future


def _drivers(arguments, history, length):
    country = arguments.get("holiday_country")
    subdiv = arguments.get("holiday_subdiv")
    if subdiv is not None and not country:
        raise ValueError("holiday_subdiv requires holiday_country.")
    if not (country or arguments.get("calendar") or "regressor_text" in arguments):
        return None
    dates = history.index
    if not isinstance(dates, pd.DatetimeIndex) or not dates.is_monotonic_increasing:
        raise ValueError("Drivers require chronological dates.")
    freq = pd.infer_freq(dates)
    if not freq:
        raise ValueError("Drivers require a regular history with no missing or duplicate dates.")
    future = pd.date_range(dates[-1], periods=length + 1, freq=freq)[1:]
    index = dates.append(future)
    features = pd.DataFrame(index=index)
    if "regressor_text" in arguments:
        features = _read_drivers(arguments["regressor_text"], index, history.columns)
    if arguments.get("calendar"):
        for name, period, numbers in [
            ("weekday", 7, index.day_of_week),
            ("month", 12, index.month - 1),
        ]:
            angle = 2 * np.pi * numbers / period
            features[f"cal_{name}_sin"] = np.sin(angle)
            features[f"cal_{name}_cos"] = np.cos(angle)
        features["cal_weekend"] = index.day_of_week >= 5
        features["cal_month_start"] = index.is_month_start
        features["cal_month_end"] = index.is_month_end
    if country:
        if country not in holidays.list_supported_countries():
            raise ValueError(f"Unsupported holiday country {country}.")
        try:
            days = holidays.country_holidays(country, subdiv=subdiv, years=index.year.unique())
        except NotImplementedError as exc:
            raise ValueError(f"Unsupported holiday subdivision {country}/{subdiv}.") from exc
        features["cal_holiday"] = [day in days for day in index.date]
    return features.astype(float)


def _candidates(quality, with_drivers):
    # Use the same small, deterministic search space on both sides of the comparison.
    models = [
        (
            "DatepartRegression",
            {"regression_model": {"model": "LinearRegression", "model_params": {}}},
        ),
        ("BasicLinearModel", {"holiday_countries_used": False}),
        ("GLM", {"family": "Gaussian"}),
    ]
    if quality == "thorough":
        for name in ("ExtraTrees", "RandomForest"):
            models.append(
                (
                    "DatepartRegression",
                    {"regression_model": {"model": name, "model_params": {"n_estimators": 64}}},
                )
            )
    transform = json.dumps({"fillna": "ffill", "transformations": {}, "transformation_params": {}})
    return pd.DataFrame(
        [
            {
                "Model": name,
                "ModelParameters": json.dumps(
                    {**options, "regression_type": "User" if with_drivers else None}
                ),
                "TransformationParameters": transform,
                "Ensemble": 0,
            }
            for name, options in models
        ]
    )


def _train(history, length, params, drivers, paired):
    options = dict(params)
    train = None
    if paired:
        template = _candidates(
            "thorough" if params["model_list"] == "fast" else "quick", drivers is not None
        )
        options.update(
            initial_template=template,
            model_list=template.Model.unique().tolist(),
            max_generations=0,
            holiday_country=None,
        )
    if drivers is not None:
        train = drivers.iloc[:-length].copy()
    model = AutoTS(forecast_length=length, **options)
    model.fit(history.copy(), future_regressor=train)
    return model


def _predict(model, future):
    prediction = model.predict(future_regressor=future)
    if future is not None and (
        not model.regressor_used or not prediction.forecast.index.equals(future.index)
    ):
        raise ValueError("AutoTS did not apply the supplied drivers on the requested dates.")
    return prediction


def _score(actual, predicted):
    if not actual.index.equals(predicted.index):
        raise ValueError("Backtest prediction dates do not match the held-out dates.")
    errors = predicted[actual.columns].to_numpy(dtype=float) - actual.to_numpy(dtype=float)
    if not np.isfinite(errors).all():
        raise ValueError("Backtest needs complete actuals and finite predictions.")
    return {
        "mae": float(np.abs(errors).mean()),
        "rmse": float(np.sqrt(np.mean(errors**2))),
        "bias": float(errors.mean()),
    }


def _backtest(history, length, params, drivers):
    train, actual = history.iloc[:-length], history.iloc[-length:]
    if len(train) < MIN_HISTORY or longest_forecast(len(train)) < length:
        raise ValueError("Backtest requires more history or a shorter forecast_length.")
    naive = pd.DataFrame([train.ffill().iloc[-1]] * length, index=actual.index)
    scores = {
        "start": str(actual.index[0]),
        "end": str(actual.index[-1]),
        "last_value": _score(actual, naive),
    }
    variants = {"without_drivers": None}
    if drivers is not None:
        variants["with_drivers"] = drivers.iloc[:-length]
    for label, inputs in variants.items():
        model = _train(train, length, params, inputs, paired=drivers is not None)
        prediction = _predict(model, None if inputs is None else inputs.iloc[-length:])
        scores[label] = {"model": prediction.model_name, **_score(actual, prediction.forecast)}
    return scores


def _advanced_fit(data_id, length, params, arguments):
    history = get_cached_object(data_id, "data")["object"]
    drivers = _drivers(arguments, history, length)
    scenario = _scenario(arguments, drivers, length)
    result = {}
    if arguments.get("backtest"):
        result["backtest"] = _backtest(history, length, params, drivers)
    if drivers is not None:
        result["drivers"] = list(drivers.columns)
        result["constant_in_history"] = list(drivers.columns[drivers.iloc[:-length].nunique() <= 1])
    model = _train(history, length, params, drivers, paired=drivers is not None)
    metadata = {
        "historical_data_id": data_id,
        "forecast_length": length,
        "series_count": len(history.columns),
    }
    prediction = _predict(model, None if drivers is None else drivers.iloc[-length:])
    result["prediction_id"] = cache_object(prediction, "prediction", metadata)
    if scenario is not None:
        alternative = _predict(model, scenario)
        result["scenario_id"] = cache_object(alternative, "prediction", metadata)
    return result


async def _forecast(arguments):
    if bool(arguments.get("text")) == bool(arguments.get("data_id")):
        raise ValueError("Pass the data either as text or as a data_id.")
    result = {}
    data_id = arguments.get("data_id")
    if not data_id:
        load = {"text": arguments["text"]}
        if arguments.get("data_format"):
            load["data_format"] = arguments["data_format"]
        loaded = await run_tool("smart_load", load)
        data_id = loaded["data_id"]
        result["data_report"] = loaded.get("report")
    length = forecast_length(arguments, history_length(data_id))
    params = search_params(arguments)

    async def fit():
        if any(
            key in arguments for key in ("regressor_text", "scenario_text", "holiday_subdiv")
        ) or any(arguments.get(key) for key in ("calendar", "holiday_country", "backtest")):
            return _advanced_fit(data_id, length, params, arguments)
        return await _fit(data_id, length, params)

    try:
        done = await fit()
    except ValueError as exc:
        if _SAMPLING_ERROR not in str(exc) or not params["max_generations"]:
            raise
        params["max_generations"] = 0
        done = await fit()
        result["note"] = "The model search ran its first round only (an AutoTS limit)."
    for key in ("drivers", "constant_in_history", "backtest"):
        if key in done:
            result[key] = done[key]
    prediction_id = done["prediction_id"]
    result.update(prediction_id=prediction_id, data_id=data_id, forecast_length=length)
    result.update(await _outputs(prediction_id))
    if "scenario_id" in done:
        scenario_id = done["scenario_id"]
        result["scenario"] = {"prediction_id": scenario_id, **await _outputs(scenario_id)}
    model = await run_tool("get_model_params", {"prediction_id": prediction_id})
    result["model"] = model.get("model_name") if isinstance(model, dict) else None
    return result


async def _outputs(prediction_id):
    return {
        output: await run_tool("get_forecast", {"prediction_id": prediction_id, "output": output})
        for output in ("forecast", "upper_forecast", "lower_forecast")
    }


async def _fit(data_id, length, params):
    return await run_tool(
        "forecast_custom",
        {"data_id": data_id, "forecast_length": length, "autots_params": params},
    )


async def _dispatch(name, arguments):
    if name == "forecast":
        return await _forecast(arguments)
    return await run_tool(name, arguments)


def to_content(result):
    if isinstance(result, dict) and "image_base64" in result:
        return [
            ImageContent(
                type="image",
                data=result["image_base64"],
                mimeType=result.get("mime_type", "image/png"),
            )
        ]
    return [TextContent(type="text", text=json.dumps(result, separators=(",", ":"), default=str))]


@app.list_tools()
async def list_tools():
    return TOOLS


@app.call_tool()
async def call_tool(name, arguments):
    arguments = check_arguments(name, arguments)
    async with _compute:
        result = await asyncio.to_thread(asyncio.run, _dispatch(name, arguments))
    if isinstance(result, dict) and result.get("error"):
        raise ValueError(str(result["error"]))
    return to_content(result)


def _protocol_stdout():
    """Keep fd 1 for the protocol alone and send everything else to stderr.

    AutoTS and the libraries under it print while fitting, some from native code,
    and one stray line on stdout breaks the client's parsing.
    """
    import anyio

    protocol = os.fdopen(os.dup(1), "wb")
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    return anyio.wrap_file(io.TextIOWrapper(protocol, encoding="utf-8", newline="\n"))


async def main():
    stdout = _protocol_stdout()
    if hasattr(os, "nice"):
        os.nice(10)  # A forecast yields to the app's own requests.
    async with stdio_server(stdout=stdout) as (read, write):
        await app.run(read, write, app.create_initialization_options())


if __name__ == "__main__":
    asyncio.run(main())
