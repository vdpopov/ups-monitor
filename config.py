"""Runtime configuration loaded from environment variables.

Everything that used to be hardcoded in app.py lives here. Override any value
by exporting an env var (e.g. UPS_INFLUX_TOKEN=...) or by dropping a `.env`
file next to app.py — see `.env.example`.
"""
from __future__ import annotations

import os
import shlex
from dataclasses import dataclass, field
from typing import Tuple


# Recognized values for UPS_CONNECTION_MODE.
CONNECTION_MODES = ("direct", "ssh")


def _bool(raw: str | None, default: bool = False) -> bool:
    if raw is None:
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _int(raw: str | None, default: int) -> int:
    if raw is None or raw == "":
        return default
    try:
        return int(raw)
    except ValueError as e:
        raise ValueError(f"expected integer, got {raw!r}") from e


def _float(raw: str | None, default: float) -> float:
    if raw is None or raw == "":
        return default
    try:
        return float(raw)
    except ValueError as e:
        raise ValueError(f"expected number, got {raw!r}") from e


def _required(name: str) -> str:
    val = os.environ.get(name)
    if not val:
        raise RuntimeError(
            f"Missing required environment variable: {name}. "
            f"See .env.example for the full list."
        )
    return val


@dataclass(frozen=True)
class Settings:
    # --- Flask server ---
    host: str
    port: int
    debug: bool

    # --- InfluxDB ---
    influx_url: str
    influx_token: str
    influx_org: str
    influx_bucket: str
    http_timeout: float           # seconds for the HTTP/curl call to Influx

    # --- Connection mode ---
    connection_mode: str          # "direct" or "ssh"

    # --- SSH (only used when connection_mode == "ssh") ---
    ssh_host: str
    ssh_user: str
    ssh_port: int
    ssh_control_path: str
    ssh_control_persist: str
    ssh_connect_timeout: int
    ssh_keepalive_interval: int
    ssh_command_timeout: int      # outer subprocess timeout
    ssh_extra_opts: Tuple[str, ...] = field(default_factory=tuple)

    # --- Cache TTLs ---
    status_ttl: int = 5
    charts_ttl: int = 15
    refresh_interval: int = 10    # background refresher loop sleep

    # --- CORS ---
    cors_origin: str = "*"

    @property
    def ssh_target(self) -> str:
        return f"{self.ssh_user}@{self.ssh_host}" if self.ssh_user else self.ssh_host

    @property
    def ssh_opts(self) -> Tuple[str, ...]:
        opts = (
            "-o", "ControlMaster=auto",
            "-o", f"ControlPath={self.ssh_control_path}",
            "-o", f"ControlPersist={self.ssh_control_persist}",
            "-o", f"ConnectTimeout={self.ssh_connect_timeout}",
            "-o", f"ServerAliveInterval={self.ssh_keepalive_interval}",
            "-o", "BatchMode=yes",
            "-p", str(self.ssh_port),
        )
        return opts + tuple(self.ssh_extra_opts)


def load_settings() -> Settings:
    # Best-effort .env loading. Optional dep; ignore if absent.
    try:
        from dotenv import load_dotenv
        load_dotenv()
    except ImportError:
        pass

    mode = os.environ.get("UPS_CONNECTION_MODE", "direct").strip().lower()
    if mode not in CONNECTION_MODES:
        raise RuntimeError(
            f"UPS_CONNECTION_MODE must be one of {CONNECTION_MODES}, got {mode!r}"
        )

    # InfluxDB defaults are deliberately *not* secret — but the token is required.
    # In direct mode you almost certainly want UPS_INFLUX_URL to be the remote
    # host's URL; in ssh mode it's evaluated remotely so "http://localhost:8086"
    # is the normal value.
    influx_url = os.environ.get("UPS_INFLUX_URL", "http://localhost:8086").rstrip("/")
    influx_token = _required("UPS_INFLUX_TOKEN")
    influx_org = os.environ.get("UPS_INFLUX_ORG", "peanut")
    influx_bucket = os.environ.get("UPS_INFLUX_BUCKET", "peanut")

    # SSH settings are only validated as "required" when we're actually in ssh mode.
    if mode == "ssh":
        ssh_host = _required("UPS_SSH_HOST")
    else:
        ssh_host = os.environ.get("UPS_SSH_HOST", "")

    extra_raw = os.environ.get("UPS_SSH_EXTRA_OPTS", "").strip()
    extra_opts: Tuple[str, ...] = tuple(shlex.split(extra_raw)) if extra_raw else ()

    return Settings(
        host=os.environ.get("UPS_HOST", "0.0.0.0"),
        port=_int(os.environ.get("UPS_PORT"), 5000),
        debug=_bool(os.environ.get("UPS_DEBUG"), False),

        influx_url=influx_url,
        influx_token=influx_token,
        influx_org=influx_org,
        influx_bucket=influx_bucket,
        http_timeout=_float(os.environ.get("UPS_HTTP_TIMEOUT"), 8.0),

        connection_mode=mode,

        ssh_host=ssh_host,
        ssh_user=os.environ.get("UPS_SSH_USER", ""),
        ssh_port=_int(os.environ.get("UPS_SSH_PORT"), 22),
        ssh_control_path=os.environ.get(
            "UPS_SSH_CONTROL_PATH", "/tmp/ssh-ups-mon-%r@%h:%p"
        ),
        ssh_control_persist=os.environ.get("UPS_SSH_CONTROL_PERSIST", "120s"),
        ssh_connect_timeout=_int(os.environ.get("UPS_SSH_CONNECT_TIMEOUT"), 5),
        ssh_keepalive_interval=_int(os.environ.get("UPS_SSH_KEEPALIVE"), 10),
        ssh_command_timeout=_int(os.environ.get("UPS_SSH_CMD_TIMEOUT"), 12),
        ssh_extra_opts=extra_opts,

        status_ttl=_int(os.environ.get("UPS_STATUS_TTL"), 5),
        charts_ttl=_int(os.environ.get("UPS_CHARTS_TTL"), 15),
        refresh_interval=_int(os.environ.get("UPS_REFRESH_INTERVAL"), 10),

        cors_origin=os.environ.get("UPS_CORS_ORIGIN", "*"),
    )
