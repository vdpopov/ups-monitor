# UPS Monitor

![UPS Monitor Dashboard](static/screenshot.png)

Real-time dashboard for a UPS exposed through [NUT (Network UPS Tools)](https://networkupstools.org/),
stored in InfluxDB 2.x via Telegraf, and rendered by a small Flask + React app.

```diagram
╭───────────────╮  USB    ╭─────╮  TCP 3493  ╭──────────╮  HTTP   ╭───────────╮
│  CyberPower   │────────▶│ NUT │───────────▶│ Telegraf │────────▶│ InfluxDB  │
│  UPS (or any  │ usbhid- │     │  upsd      │  inputs. │ /api/v2 │     2.x   │
│  NUT-supported│  ups    │     │            │   upsd   │  /write │           │
│  device)      │  driver │     │            │          │         │           │
╰───────────────╯         ╰─────╯            ╰──────────╯         ╰─────┬─────╯
                                                                        │
                                                          ╭─────────────┴──────────────╮
                                                          │ Direct HTTP  or  SSH+curl  │
                                                          ╰─────────────┬──────────────╯
                                                                        ▼
                                                                ╭───────────────╮
                                                                │  Flask API    │
                                                                │  (this repo)  │
                                                                ╰───────┬───────╯
                                                                        ▼
                                                                ╭───────────────╮
                                                                │ React Dashboard│
                                                                ╰───────────────╯
```

The Flask backend can reach InfluxDB two ways, picked at runtime via
`UPS_CONNECTION_MODE`:

- **`direct`** — plain HTTP. Use when the dashboard host can reach Influx
  directly (same LAN, port-forward, VPN, etc.).
- **`ssh`** — runs `curl` on the UPS host over a persistent SSH ControlMaster
  socket. Use when Influx is firewalled and only the UPS host can reach it.

---

## What you need

| Component          | Where it runs                | Why                                                |
|--------------------|------------------------------|----------------------------------------------------|
| UPS                | Plugged into the UPS host    | Source of truth                                    |
| NUT                | UPS host                     | Talks to the UPS over USB/serial, exposes a socket |
| Telegraf           | UPS host (or anywhere)       | Polls NUT, ships metrics to Influx                 |
| InfluxDB 2.x       | UPS host (or anywhere)       | Time-series storage                                |
| This app           | Anywhere with HTTP access    | Backend + dashboard                                |

Telegraf and InfluxDB don't have to live on the UPS host — NUT just has to be
reachable from Telegraf, and Influx has to be reachable from this app (directly
or via SSH).

---

## 1. NUT on the UPS host

Install (Debian/Ubuntu):

```bash
sudo apt install nut-server nut-client
```

`/etc/nut/ups.conf` — declare your UPS. Replace driver, vendor ID and `desc`
with what matches your device (see [the NUT hardware list](https://networkupstools.org/stable-hcl.html)):

```ini
[cyberpower]
  driver = usbhid-ups
  port   = auto
  vendorid = 0764
  desc = "Cyber Power CP1500"
```

`/etc/nut/upsd.users` — a user for Telegraf to authenticate as:

```ini
[upsmon]
  password = changeme
  upsmon primary
```

`/etc/nut/nut.conf`:

```ini
MODE=standalone
```

Enable and start:

```bash
sudo systemctl enable --now nut-server nut-monitor
```

Verify it works:

```bash
upsc cyberpower
```

You should see a list of fields (`battery.charge: 100`, `ups.status: OL`, etc.).
Note the UPS name (`cyberpower` here) — Telegraf and the app key off it.

---

## 2. InfluxDB 2.x (Docker)

```bash
docker run -d --name influxdb2 --restart unless-stopped \
  -p 8086:8086 \
  -v influxdb2-data:/var/lib/influxdb2 \
  -v influxdb2-config:/etc/influxdb2 \
  influxdb:2
```

Open `http://<host>:8086` and complete the first-run wizard:

- **Org**:    `peanut`  (or whatever — keep this value)
- **Bucket**: `peanut`  (or whatever — keep this value)
- **Admin token**: copy it; this is your `UPS_INFLUX_TOKEN`

If you change the org/bucket names, set `UPS_INFLUX_ORG` and `UPS_INFLUX_BUCKET`
in `.env` to match.

---

## 3. Telegraf (Docker)

The app expects measurement name `cyberpower` and a handful of specific field
names. Telegraf's `inputs.upsd` produces some of them out of the box; the
others need a small `processors.rename` block.

Create `~/telegraf/telegraf.conf`:

```toml
[agent]
  interval = "10s"
  flush_interval = "10s"
  omit_hostname = true

# --- input: scrape NUT ---
[[inputs.upsd]]
  server = "localhost"      # NUT host
  port   = 3493
  force_float = true

# --- rename: produce the field names the dashboard expects ---
[[processors.rename]]

  # Rename the measurement from "upsd" (default) to "cyberpower".
  [[processors.rename.replace]]
    measurement = "upsd"
    dest = "cyberpower"

  # Critical field renames (NUT dot-notation, used by the dashboard).
  [[processors.rename.replace]]
    field = "ups_status"
    dest  = "ups.status"
  [[processors.rename.replace]]
    field = "battery_charge_percent"
    dest  = "battery.charge"
  [[processors.rename.replace]]
    field = "input_voltage"
    dest  = "input.voltage"
  [[processors.rename.replace]]
    field = "output_voltage"
    dest  = "output.voltage"

# --- output: InfluxDB 2 ---
[[outputs.influxdb_v2]]
  urls         = ["http://localhost:8086"]
  token        = "PASTE-YOUR-INFLUX-TOKEN-HERE"
  organization = "peanut"
  bucket       = "peanut"
```

The dashboard also uses `real_power`, `nominal_power`, `load_percent`,
`time_left_ns` and `status_flags` — those are the *default* names from
`inputs.upsd`, so no rename needed.

Run Telegraf:

```bash
docker run -d --name telegraf --restart unless-stopped \
  --network host \
  -v ~/telegraf/telegraf.conf:/etc/telegraf/telegraf.conf:ro \
  telegraf:latest
```

(`--network host` is the easy way to reach NUT on `localhost:3493` and Influx
on `localhost:8086`. If you split hosts, drop `host` networking and point
`server = "..."` / `urls = ["http://..."]` at the real addresses.)

Check it's writing:

```bash
docker logs telegraf | tail
```

---

## 4. This app (backend + dashboard)

### Backend

```bash
git clone <this-repo>
cd ups_monitor
python -m venv venv
source venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
$EDITOR .env                 # see "Configuration" below
python app.py                # dev server on :5000
```

For production, run under gunicorn (1 worker — the in-memory cache shouldn't
be duplicated, and the app is already threaded internally):

```bash
gunicorn -w 1 -k gthread --threads 8 -b 0.0.0.0:5000 app:app
```

A minimal systemd unit at `/etc/systemd/system/ups-monitor.service`:

```ini
[Unit]
Description=UPS monitor backend
After=network.target

[Service]
Type=simple
User=ups-monitor
WorkingDirectory=/opt/ups_monitor
EnvironmentFile=/opt/ups_monitor/.env
ExecStart=/opt/ups_monitor/venv/bin/gunicorn -w 1 -k gthread --threads 8 -b 0.0.0.0:5000 app:app
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

### Frontend

```bash
cd frontend
npm install
npm run build          # → frontend/dist/  (static files; serve with nginx/caddy)
# or for dev:
npm run dev            # → :5173, proxies /api → :5000
```

Point your reverse proxy at `frontend/dist/` for static assets and at the
Flask backend for `/status`, `/charts`, `/timeseries`, `/daily/<date>`,
`/peak`, `/uptime`, `/healthz`.

---

## Configuration

Everything is environment-variable driven. Drop a `.env` file next to
`app.py` (auto-loaded via python-dotenv) or export the vars from systemd.
See [.env.example](.env.example) for the full list.

### Required

| Var                  | Notes                                                              |
|----------------------|--------------------------------------------------------------------|
| `UPS_INFLUX_TOKEN`   | The token from the InfluxDB setup wizard                           |
| `UPS_SSH_HOST`       | Only required when `UPS_CONNECTION_MODE=ssh`                       |

### Picking a connection mode

```ini
UPS_CONNECTION_MODE=direct     # default — HTTP from this process
# or
UPS_CONNECTION_MODE=ssh        # run curl on a remote host via SSH
```

**direct** — set `UPS_INFLUX_URL` to wherever Influx actually lives. Easiest
path; works as long as the dashboard host can reach the Influx port (which
might mean an SSH port-forward like `ssh -N -L 8086:localhost:8086 user@host`
during testing).

**ssh** — set `UPS_SSH_HOST` + `UPS_SSH_USER` and make sure key-based auth
works non-interactively (`BatchMode=yes`). `UPS_INFLUX_URL` is evaluated on
the remote host, so `http://localhost:8086` is the normal value. A persistent
ControlMaster socket is created at `UPS_SSH_CONTROL_PATH` so subsequent calls
are fast (~50ms instead of ~1.5s per cold connect).

### Useful optional knobs

| Var                       | Default                           | What it does                              |
|---------------------------|-----------------------------------|-------------------------------------------|
| `UPS_HOST` / `UPS_PORT`   | `0.0.0.0` / `5000`                | Where Flask listens                       |
| `UPS_DEBUG`               | `false`                           | Flask debug mode (do not enable in prod)  |
| `UPS_CORS_ORIGIN`         | `*`                               | Restrict in prod, e.g. `https://ups.lan`  |
| `UPS_INFLUX_URL`          | `http://localhost:8086`           | Influx HTTP endpoint                      |
| `UPS_INFLUX_ORG`          | `peanut`                          | Must match the org you created            |
| `UPS_INFLUX_BUCKET`       | `peanut`                          | Must match the bucket you created         |
| `UPS_HTTP_TIMEOUT`        | `8`                               | Seconds for a single Influx HTTP call     |
| `UPS_STATUS_TTL`          | `5`                               | Cache TTL for `/status` (seconds)         |
| `UPS_CHARTS_TTL`          | `15`                              | Cache TTL for `/charts` (seconds)         |
| `UPS_REFRESH_INTERVAL`    | `10`                              | Background cache-warmer cycle (seconds)   |
| `UPS_SSH_USER`            | _(empty)_                         | Username; omit to use SSH config default  |
| `UPS_SSH_PORT`            | `22`                              | SSH port                                  |
| `UPS_SSH_EXTRA_OPTS`      | _(empty)_                         | Extra `ssh -o ...` flags, shell-quoted    |

---

## Endpoints

| Route               | Purpose                                                      |
|---------------------|--------------------------------------------------------------|
| `GET /healthz`      | Cheap liveness probe, no upstream call                       |
| `GET /status`       | Current UPS state + all latest metric values (cached)        |
| `GET /charts`       | Power / battery / voltage series for a range (cached)        |
| `GET /timeseries`   | Single field over a range (`?field=…&range=…&interval=…`)    |
| `GET /daily/<date>` | Daily summary + hourly breakdown (`YYYY-MM-DD`)              |
| `GET /peak`         | Peak `real_power` in the last 30 days                        |
| `GET /uptime`       | First / last data point in the last 90 days                  |

All responses are JSON. The cache serves last-known-good (marked `stale: true`)
if a build fails, so a brief Influx outage doesn't blank the dashboard.

---

## Troubleshooting

**`Missing required environment variable: UPS_INFLUX_TOKEN`** — no `.env` file
and the var isn't exported. That's expected: there's no hardcoded fallback.

**Dashboard shows dashes / `Stale (Ns)`** — the upstream call failed. Check
`docker logs influxdb2` / `docker logs telegraf`, and try `upsc <upsname>` to
confirm NUT itself is happy.

**Wrong status pill color** — the backend translates NUT codes (`OL`, `OB`,
`LB`, …) to human labels (`Online`, `On Battery`, `Low Battery`). If you see
the raw code instead, the frontend isn't rebuilt — run `npm run build` again
or check that the backend is the new version.

**`SSH/curl failed (rc=255)`** in `ssh` mode — usually means `BatchMode=yes`
rejected an interactive key prompt. Verify `ssh user@host true` runs without a
password from the same user as Flask.
