"""UPS monitor backend.

Two ways to reach InfluxDB, selected via UPS_CONNECTION_MODE:
  * direct - HTTP from this process (use when the network allows it)
  * ssh    - run curl on a remote host over SSH with a persistent ControlMaster
             (originally needed because Influx was only reachable from one box)

All knobs live in config.py / environment variables. No secrets or hosts are
hardcoded here.
"""
from __future__ import annotations

import base64
import logging
import subprocess
import threading
import time
from datetime import datetime, timedelta, timezone

from flask import Flask, jsonify, request

from config import Settings, load_settings


# ---------------------------------------------------------------------------
# Bootstrap
# ---------------------------------------------------------------------------

settings: Settings = load_settings()

logging.basicConfig(
    level=logging.DEBUG if settings.debug else logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)
log = logging.getLogger("ups-monitor")

app = Flask(__name__)


# ---------------------------------------------------------------------------
# InfluxDB clients
# ---------------------------------------------------------------------------

class InfluxClient:
    """Returns raw CSV text from a Flux query. Subclasses pick the transport."""

    def query_csv(self, flux: str) -> str:
        raise NotImplementedError

    def warm(self) -> None:
        """Optional: pre-establish any connection state on startup."""


class DirectInfluxClient(InfluxClient):
    """Talks to InfluxDB over plain HTTP from this process."""

    def __init__(self, s: Settings) -> None:
        import requests

        self._requests = requests
        self._settings = s
        self._session = requests.Session()
        self._session.headers.update({
            "Authorization": f"Token {s.influx_token}",
            "Content-Type": "application/vnd.flux",
            "Accept": "application/csv",
        })

    def query_csv(self, flux: str) -> str:
        s = self._settings
        try:
            r = self._session.post(
                f"{s.influx_url}/api/v2/query",
                params={"org": s.influx_org},
                data=flux.encode("utf-8"),
                timeout=s.http_timeout,
            )
        except self._requests.RequestException as e:
            raise RuntimeError(f"InfluxDB request failed: {e}") from e
        if not r.ok:
            raise RuntimeError(
                f"InfluxDB returned {r.status_code}: {r.text.strip()[:200]}"
            )
        return r.text


class SshInfluxClient(InfluxClient):
    """Runs curl against InfluxDB on a remote host over SSH.

    Uses an OpenSSH ControlMaster so subsequent calls reuse the same TCP
    connection (~1-2s first call, ~50ms after).
    """

    def __init__(self, s: Settings) -> None:
        self._settings = s
        self._ssh_target = s.ssh_target
        self._ssh_opts = list(s.ssh_opts)

    def warm(self) -> None:
        try:
            subprocess.run(
                ["ssh", *self._ssh_opts, self._ssh_target, "true"],
                capture_output=True, text=True, timeout=10,
            )
            log.info("SSH ControlMaster warmed for %s", self._ssh_target)
        except Exception as e:
            log.warning("SSH warm failed: %s", e)

    def query_csv(self, flux: str) -> str:
        s = self._settings
        # base64-pipe the query in to avoid quoting headaches across the shell.
        flux_b64 = base64.b64encode(flux.encode("utf-8")).decode("ascii")
        remote_cmd = (
            f"echo '{flux_b64}' | base64 -d > /tmp/flux.flux && "
            f"curl -s --max-time {int(s.http_timeout)} "
            f"'{s.influx_url}/api/v2/query?org={s.influx_org}' "
            f"-H 'Authorization: Token {s.influx_token}' "
            f"-H 'Content-Type: application/vnd.flux' "
            f"-d @/tmp/flux.flux"
        )
        try:
            result = subprocess.run(
                ["ssh", *self._ssh_opts, self._ssh_target, remote_cmd],
                capture_output=True, text=True,
                timeout=s.ssh_command_timeout,
            )
        except subprocess.TimeoutExpired as e:
            raise RuntimeError(f"SSH timeout: {e}") from e
        if result.returncode != 0:
            raise RuntimeError(
                f"SSH/curl failed (rc={result.returncode}): "
                f"{result.stderr.strip()[:200]}"
            )
        return result.stdout


def _make_client(s: Settings) -> InfluxClient:
    if s.connection_mode == "direct":
        return DirectInfluxClient(s)
    if s.connection_mode == "ssh":
        return SshInfluxClient(s)
    # load_settings already validates the mode; this is defensive.
    raise RuntimeError(f"unknown connection mode: {s.connection_mode}")


influx: InfluxClient = _make_client(settings)
log.info("InfluxDB client: %s (%s)", type(influx).__name__, settings.connection_mode)


# ---------------------------------------------------------------------------
# Response cache (single-flight, with last-known-good fallback)
# ---------------------------------------------------------------------------

_cache_lock = threading.Lock()
_last_good: dict[str, dict] = {}   # key -> {'value': dict, 'ts': float}
_inflight: dict[str, threading.Event] = {}


def serve_cached(key, ttl, build):
    """Serve from cache if fresh; rebuild otherwise; on build failure fall back
    to last-known-good marked as stale rather than 500ing the dashboard.

    Single-flight: if a build for `key` is already in progress, wait for it
    instead of spawning another upstream call."""
    now = time.time()
    with _cache_lock:
        entry = _last_good.get(key)
        if entry and (now - entry["ts"]) < ttl:
            return jsonify(entry["value"])
        event = _inflight.get(key)
        if event is None:
            event = threading.Event()
            _inflight[key] = event
            should_build = True
        else:
            should_build = False

    if not should_build:
        event.wait(timeout=15)
        with _cache_lock:
            entry = _last_good.get(key)
        if entry:
            return jsonify(entry["value"])
        return jsonify({"error": "build in progress, no cached value yet"}), 503

    try:
        value = build()
        with _cache_lock:
            _last_good[key] = {"value": value, "ts": time.time()}
        return jsonify(value)
    except Exception as e:
        log.warning("build failed for %s: %s", key, e)
        with _cache_lock:
            entry = _last_good.get(key)
        if entry:
            stale = dict(entry["value"])
            stale["stale"] = True
            stale["age_sec"] = int(time.time() - entry["ts"])
            return jsonify(stale)
        return jsonify({"error": str(e)}), 503
    finally:
        with _cache_lock:
            _inflight.pop(key, None)
        event.set()


# ---------------------------------------------------------------------------
# Background warmers
# ---------------------------------------------------------------------------

# Ranges the UI lets users pick. We pre-warm all of them so switching the
# range button always hits a warm cache instead of paying for a cold query.
WARM_RANGES = ("1h", "6h", "24h", "7d")


def _refresh_status():
    try:
        value = _build_status()
        with _cache_lock:
            _last_good["status"] = {"value": value, "ts": time.time()}
    except Exception as e:
        log.warning("background status refresh failed: %s", e)


def _refresh_charts(tr):
    try:
        interval = auto_interval(tr)
        key = f"charts:{tr}:{interval}"
        value = _build_charts(tr, interval)
        with _cache_lock:
            _last_good[key] = {"value": value, "ts": time.time()}
    except Exception as e:
        log.warning("background charts refresh failed (%s): %s", tr, e)


def _background_refresher():
    while True:
        _refresh_status()
        for tr in WARM_RANGES:
            _refresh_charts(tr)
        time.sleep(settings.refresh_interval)


_bg_started = False
_bg_lock = threading.Lock()


def _start_background_tasks():
    """Start the connection warmer and cache refresher. Idempotent so it's
    safe to call from both `__main__` and at module import (gunicorn)."""
    global _bg_started
    with _bg_lock:
        if _bg_started:
            return
        _bg_started = True
    threading.Thread(target=influx.warm, daemon=True, name="influx-warm").start()
    threading.Thread(
        target=_background_refresher, daemon=True, name="cache-warmer"
    ).start()


# ---------------------------------------------------------------------------
# CORS
# ---------------------------------------------------------------------------

@app.after_request
def add_cors_headers(response):
    response.headers["Access-Control-Allow-Origin"] = settings.cors_origin
    response.headers["Access-Control-Allow-Headers"] = "Content-Type"
    response.headers["Access-Control-Allow-Methods"] = "GET, OPTIONS"
    return response


# ---------------------------------------------------------------------------
# Flux helpers
# ---------------------------------------------------------------------------

def run_flux(flux_query: str) -> list[dict]:
    """Run a Flux query, parse CSV response into a list of row dicts.

    Raises RuntimeError on transport / HTTP failure so the cache layer can
    serve stale data instead of partial / garbage results.
    """
    csv_text = influx.query_csv(flux_query)
    return _parse_influx_csv(csv_text)


def _parse_influx_csv(text: str) -> list[dict]:
    lines = [l for l in text.strip().split("\n") if l]
    if not lines:
        return []

    # InfluxDB returns multiple CSV tables, each with its own header row.
    # Track the current header so columns stay aligned across tables.
    headers = None
    rows: list[dict] = []
    for line in lines:
        values = line.split(",")
        if len(values) > 1 and values[1] == "result":
            headers = [h.strip() for h in values]
            continue
        if headers is None:
            continue
        row = {h: (values[i].strip() if i < len(values) else "")
               for i, h in enumerate(headers)}
        rows.append(row)
    return rows


def parse_value(val):
    if val is None or val == "":
        return None
    try:
        if "." in val:
            return float(val)
        return int(val)
    except ValueError:
        return val


def auto_interval(time_range: str) -> str:
    """Pick a sensible aggregation window so we return ~300 points max."""
    units = {"m": 60, "h": 3600, "d": 86400, "w": 604800}
    try:
        num = int("".join(c for c in time_range if c.isdigit()))
        unit = time_range[-1]
        total_seconds = num * units.get(unit, 3600)
    except (ValueError, KeyError):
        total_seconds = 3600

    target_points = 300
    seconds_per_point = max(total_seconds // target_points, 10)

    for window_sec, label in [
        (10, "10s"), (30, "30s"), (60, "1m"), (120, "2m"), (300, "5m"),
        (600, "10m"), (900, "15m"), (1800, "30m"), (3600, "1h"),
        (7200, "2h"), (21600, "6h"), (43200, "12h"), (86400, "1d"),
    ]:
        if seconds_per_point <= window_sec:
            return label
    return "1d"


def parse_time(val):
    if not val:
        return None
    try:
        return datetime.fromisoformat(val.replace("Z", "+00:00"))
    except ValueError:
        return val


def to_cdt(utc_dt):
    return utc_dt.astimezone(timezone(timedelta(hours=-5)))


def format_cdt(dt):
    return to_cdt(dt).strftime("%m/%d %H:%M CDT")


# NUT (Network UPS Tools) status tokens → human-readable labels.
# The first three intentionally match the colored states in the frontend's
# StatusPill (Online / On Battery / Low Battery) so the pill lights up.
NUT_STATUS_LABELS = {
    "OL":      "Online",
    "OB":      "On Battery",
    "LB":      "Low Battery",
    "HB":      "High Battery",
    "RB":      "Replace Battery",
    "CHRG":    "Charging",
    "DISCHRG": "Discharging",
    "BYPASS":  "On Bypass",
    "CAL":     "Calibrating",
    "OFF":     "Off",
    "OVER":    "Overloaded",
    "TRIM":    "Trimming Voltage",
    "BOOST":   "Boosting Voltage",
    "FSD":     "Forced Shutdown",
}


def decode_status(raw):
    """Turn a NUT `ups.status` value (e.g. "OL", "OL CHRG", "OB DISCHRG LB")
    into a single human label. Priority is worst-state-first so the pill
    reflects the condition that actually matters."""
    if raw is None or raw == "":
        return "Unknown"
    tokens = {t.upper() for t in str(raw).split()}
    # Priority order: the most urgent state wins the pill.
    for token in ("LB", "OB", "OL"):
        if token in tokens:
            return NUT_STATUS_LABELS[token]
    labeled = sorted(NUT_STATUS_LABELS[t] for t in tokens if t in NUT_STATUS_LABELS)
    if labeled:
        return " + ".join(labeled)
    # Unknown token(s) — surface them so we can add them to the table later.
    return str(raw)


# ---------------------------------------------------------------------------
# Endpoint builders
# ---------------------------------------------------------------------------

def _build_status():
    rows = run_flux(f'''from(bucket:"{settings.influx_bucket}")
  |> range(start:-1h)
  |> filter(fn: (r) => r._measurement == "cyberpower")
  |> group(columns: ["_field"])
  |> last()''')

    metrics = {}
    for row in rows:
        field = row.get("_field", "")
        if not field or field.startswith("_") or field in ("result", "table"):
            continue
        val = parse_value(row.get("_value", ""))
        if val is None:
            continue
        if isinstance(val, float):
            val = round(val, 2)
        metrics[field] = val

    raw_status = metrics.get("ups.status", "")
    status_label = decode_status(raw_status)

    time_left_ns = metrics.get("time_left_ns")
    time_left_hours = round(time_left_ns / 1e12, 1) if time_left_ns is not None else None

    nominal_power = metrics.get("nominal_power", 0)
    real_power = metrics.get("real_power", 0)
    headroom = (nominal_power - real_power) if (nominal_power and real_power is not None) else None

    return {
        "status": status_label,
        "status_raw": raw_status,
        "metrics": metrics,
        "time_left_hours": time_left_hours,
        "headroom": headroom,
        "timestamp": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    }


@app.route("/status")
def status():
    return serve_cached("status", ttl=settings.status_ttl, build=_build_status)


@app.route("/timeseries")
def timeseries():
    """Get time series data for a specific field."""
    field = request.args.get("field", "real_power")
    time_range = request.args.get("range", "1h")
    interval = request.args.get("interval") or auto_interval(time_range)

    flux_query = f'''from(bucket:"{settings.influx_bucket}")
  |> range(start:-{time_range})
  |> filter(fn: (r) => r._measurement == "cyberpower")
  |> filter(fn: (r) => r._field == "{field}")
  |> aggregateWindow(every:{interval}, fn:mean, createEmpty:false)'''

    rows = run_flux(flux_query)

    data = []
    for row in rows:
        time_str = row.get("_time", "")
        val = parse_value(row.get("_value", ""))
        if not time_str or val is None:
            continue
        dt = parse_time(time_str)
        if not isinstance(dt, datetime):
            continue
        data.append({
            "time": to_cdt(dt).strftime("%Y-%m-%dT%H:%M:%S-05:00"),
            "value": val,
        })

    return jsonify({
        "field": field,
        "range": time_range,
        "interval": interval,
        "data": data,
        "count": len(data),
    })


def _build_charts(time_range, interval):
    flux_query = f'''from(bucket:"{settings.influx_bucket}")
  |> range(start:-{time_range})
  |> filter(fn: (r) => r._measurement == "cyberpower")
  |> filter(fn: (r) => r._field == "real_power" or r._field == "battery.charge" or r._field == "input.voltage" or r._field == "output.voltage")
  |> aggregateWindow(every:{interval}, fn:mean, createEmpty:false)
  |> keep(columns:["_time","_value","_field"])'''

    rows = run_flux(flux_query)

    series = {"power": [], "battery": [], "voltage_in": {}, "voltage_out": {}}
    field_map = {
        "real_power":     "power",
        "battery.charge": "battery",
        "input.voltage":  "voltage_in",
        "output.voltage": "voltage_out",
    }

    for row in rows:
        field = row.get("_field", "")
        bucket = field_map.get(field)
        if not bucket:
            continue
        time_str = row.get("_time", "")
        val = parse_value(row.get("_value", ""))
        if not time_str or val is None:
            continue
        dt = parse_time(time_str)
        if not isinstance(dt, datetime):
            continue
        if isinstance(val, float):
            val = round(val, 2)
        iso = to_cdt(dt).strftime("%Y-%m-%dT%H:%M:%S-05:00")
        if bucket in ("power", "battery"):
            series[bucket].append({"time": iso, "value": val})
        else:
            series[bucket][iso] = val

    all_times = sorted(set(series["voltage_in"]) | set(series["voltage_out"]))
    voltage = [
        {
            "time":   t,
            "input":  series["voltage_in"].get(t),
            "output": series["voltage_out"].get(t),
        }
        for t in all_times
    ]

    return {
        "range":    time_range,
        "interval": interval,
        "power":    series["power"],
        "battery":  series["battery"],
        "voltage":  voltage,
    }


@app.route("/charts")
def charts():
    """All chart series in a single InfluxDB query (cuts overhead 4x)."""
    time_range = request.args.get("range", "24h")
    interval = request.args.get("interval") or auto_interval(time_range)
    return serve_cached(
        f"charts:{time_range}:{interval}",
        ttl=settings.charts_ttl,
        build=lambda: _build_charts(time_range, interval),
    )


@app.route("/daily/<date>")
def daily_summary(date):
    start = f"{date}T00:00:00Z"
    end = f"{date}T23:59:59Z"

    rows = run_flux(f'''from(bucket:"{settings.influx_bucket}")
  |> range(start:{start}, stop:{end})
  |> filter(fn: (r) => r._measurement == "cyberpower")
  |> filter(fn: (r) => r._field == "real_power" or r._field == "battery.charge" or r._field == "input.voltage" or r._field == "output.voltage" or r._field == "load_percent")
  |> mean()''')

    metrics = {}
    for row in rows:
        field = row.get("_field", "")
        val = parse_value(row.get("_value", ""))
        metrics[field] = val

    hourly_rows = run_flux(f'''from(bucket:"{settings.influx_bucket}")
  |> range(start:{start}, stop:{end})
  |> filter(fn: (r) => r._measurement == "cyberpower")
  |> filter(fn: (r) => r._field == "real_power")
  |> aggregateWindow(every:1h, fn:mean)''')

    hourly = []
    for row in hourly_rows:
        time_str = row.get("_time", "")
        val = parse_value(row.get("_value", ""))
        if time_str:
            dt = parse_time(time_str)
            hourly.append({
                "time": to_cdt(dt).strftime("%H:00 CDT"),
                "power": val,
            })

    active = [h for h in hourly if h["power"] is not None]
    kwh = None
    if active:
        total_wh = sum(h["power"] for h in active)
        kwh = total_wh / 1000

    return jsonify({
        "date": date,
        "metrics": metrics,
        "hourly": hourly,
        "kwh": kwh,
        "active_hours": len(active),
    })


@app.route("/peak")
def peak_power():
    rows = run_flux(f'''from(bucket:"{settings.influx_bucket}")
  |> range(start:-30d)
  |> filter(fn: (r) => r._measurement == "cyberpower")
  |> filter(fn: (r) => r._field == "real_power")
  |> max()''')

    if rows:
        return jsonify({
            "peak_power": parse_value(rows[0].get("_value", "")),
            "time": format_cdt(parse_time(rows[0].get("_time", ""))),
        })
    return jsonify({"error": "No data"})


@app.route("/uptime")
def uptime():
    first = run_flux(f'''from(bucket:"{settings.influx_bucket}")
  |> range(start:-90d)
  |> filter(fn: (r) => r._measurement == "cyberpower")
  |> filter(fn: (r) => r._field == "real_power")
  |> sort(columns:["_time"])
  |> limit(n:1)''')

    last = run_flux(f'''from(bucket:"{settings.influx_bucket}")
  |> range(start:-90d)
  |> filter(fn: (r) => r._measurement == "cyberpower")
  |> filter(fn: (r) => r._field == "real_power")
  |> sort(columns:["_time"], desc:true)
  |> limit(n:1)''')

    return jsonify({
        "first": format_cdt(parse_time(first[0].get("_time", ""))) if first else None,
        "last": format_cdt(parse_time(last[0].get("_time", ""))) if last else None,
    })


@app.route("/healthz")
def healthz():
    """Cheap liveness probe — no upstream call."""
    return jsonify({"ok": True, "mode": settings.connection_mode})


# ---------------------------------------------------------------------------
# Startup
# ---------------------------------------------------------------------------

# Run under gunicorn? Then this module is imported but `__main__` doesn't run.
# Kick off the warmers at import time so the cache is hot regardless.
_start_background_tasks()


if __name__ == "__main__":
    # threaded=True so concurrent /status + /charts don't queue.
    # use_reloader=False because the reloader spawns a child that interferes
    # with the SSH ControlMaster socket on restart.
    app.run(
        host=settings.host,
        port=settings.port,
        debug=settings.debug,
        threaded=True,
        use_reloader=False,
    )
