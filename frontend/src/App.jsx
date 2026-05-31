import { useState, useEffect, useRef, useCallback, useMemo, useId } from 'react'
import axios from 'axios'

// Bound every request so a stuck Vite proxy or Flask hiccup can't leave
// the dashboard waiting forever. Retry-once is handled in fetchData.
// Timeout sized for the rare cold-cache 7d query that has to walk InfluxDB.
const http = axios.create({ baseURL: '/api', timeout: 15000 })
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  ReferenceLine,
} from 'recharts'

const RANGES = [
  { label: '1H', value: '1h' },
  { label: '6H', value: '6h' },
  { label: '24H', value: '24h' },
  { label: '7D', value: '7d' },
]

// ---------- helpers ----------

const fmtTick = (iso, range) => {
  const d = new Date(iso)
  if (range === '7d' || range === '30d') {
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  }
  return d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })
}

const fmtFullTime = (iso) => {
  const d = new Date(iso)
  return d.toLocaleString('en-US', {
    month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  })
}

const fmtNum = (n, decimals = 0) => {
  if (n == null || Number.isNaN(Number(n))) return null
  return Number(Number(n).toFixed(decimals)).toString()
}

// ---------- theme ----------

const useTheme = () => {
  const [theme, setTheme] = useState(() =>
    typeof document !== 'undefined' && document.documentElement.classList.contains('dark') ? 'dark' : 'light'
  )

  const setAndPersist = useCallback((next) => {
    document.documentElement.classList.toggle('dark', next === 'dark')
    try { localStorage.setItem('theme', next) } catch { /* ignore */ }
    setTheme(next)
  }, [])

  return { theme, toggleTheme: () => setAndPersist(theme === 'dark' ? 'light' : 'dark') }
}

// Recharts colors that can't be set with Tailwind classes. Theme-aware.
const chartPalette = (isDark) => ({
  axis:    isDark ? '#64748b' : '#94a3b8', // slate-500 / slate-400
  grid:    isDark ? '#ffffff10' : '#0f172a14',
  cursor:  isDark ? '#ffffff20' : '#0f172a20',
  refLine: isDark ? '#ffffff20' : '#0f172a25',
  // Series accents picked for AA contrast on both backgrounds
  power:   isDark ? '#22d3ee' : '#0891b2', // cyan
  battery: isDark ? '#34d399' : '#059669', // emerald
  input:   isDark ? '#a78bfa' : '#7c3aed', // violet
  output:  isDark ? '#fbbf24' : '#d97706', // amber
})

// ---------- presentational ----------

const StatusPill = ({ status }) => {
  const map = {
    'On Battery':  { dot: 'bg-amber-500',   text: 'text-amber-700 dark:text-amber-300',     ring: 'ring-amber-500/30' },
    'Low Battery': { dot: 'bg-rose-500',    text: 'text-rose-700 dark:text-rose-300',       ring: 'ring-rose-500/30' },
    'Online':      { dot: 'bg-emerald-500', text: 'text-emerald-700 dark:text-emerald-300', ring: 'ring-emerald-500/30' },
  }
  const s = map[status] || { dot: 'bg-slate-400', text: 'text-slate-600 dark:text-slate-300', ring: 'ring-slate-400/30' }
  return (
    <span className={`inline-flex items-center gap-2 rounded-full bg-white px-3 py-1.5 text-sm font-medium shadow-sm ring-1 dark:bg-white/5 dark:shadow-none ${s.ring} ${s.text}`}>
      <span className="relative flex h-2 w-2">
        <span className={`absolute inline-flex h-full w-full animate-ping rounded-full ${s.dot} opacity-60`} />
        <span className={`relative inline-flex h-2 w-2 rounded-full ${s.dot}`} />
      </span>
      {status || 'Unknown'}
    </span>
  )
}

const ThemeToggle = ({ theme, onToggle }) => (
  <button
    onClick={onToggle}
    title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
    aria-label="Toggle theme"
    className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 shadow-sm hover:bg-slate-50 dark:border-white/5 dark:bg-slate-900/60 dark:text-slate-300 dark:hover:bg-slate-800/60"
  >
    {theme === 'dark' ? (
      /* Sun */
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
      </svg>
    ) : (
      /* Moon */
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
      </svg>
    )}
  </button>
)

const StatCard = ({ label, value, suffix, sub, accent = 'cyan', children }) => {
  const accents = {
    cyan:    { sheen: 'from-cyan-500/10 to-transparent',    text: 'text-cyan-700 dark:text-cyan-300' },
    amber:   { sheen: 'from-amber-500/10 to-transparent',   text: 'text-amber-700 dark:text-amber-300' },
    emerald: { sheen: 'from-emerald-500/10 to-transparent', text: 'text-emerald-700 dark:text-emerald-300' },
    violet:  { sheen: 'from-violet-500/10 to-transparent',  text: 'text-violet-700 dark:text-violet-300' },
  }
  const a = accents[accent]
  return (
    <div className="relative overflow-hidden rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm shadow-slate-200/40 dark:border-white/5 dark:bg-slate-900/60 dark:shadow-lg dark:shadow-black/20 dark:backdrop-blur">
      <div className={`pointer-events-none absolute inset-x-0 -top-px h-24 bg-gradient-to-b ${a.sheen}`} />
      <div className="relative">
        <p className="text-xs font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">{label}</p>
        <div className="mt-2 flex items-baseline gap-1">
          <span className={`text-4xl font-semibold tabular-nums ${a.text}`}>
            {value ?? '—'}
          </span>
          {value != null && suffix && (
            <span className="text-lg font-medium text-slate-400 dark:text-slate-500">{suffix}</span>
          )}
        </div>
        {sub && <p className="mt-1 text-xs text-slate-500 dark:text-slate-500">{sub}</p>}
        {children}
      </div>
    </div>
  )
}

// `invert` flips the color semantics:
//   default (load):    high = bad   (red >80%, amber >60%, green otherwise)
//   invert  (battery): high = good  (red <20%, amber <50%, green otherwise)
const LoadBar = ({ pct, invert = false }) => {
  const value = Math.max(0, Math.min(100, pct ?? 0))
  const color = invert
    ? value < 20 ? 'bg-rose-500' : value < 50 ? 'bg-amber-500' : 'bg-emerald-500'
    : value > 80 ? 'bg-rose-500' : value > 60 ? 'bg-amber-500' : 'bg-emerald-500'
  return (
    <div className="mt-3">
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-white/5">
        <div className={`h-full rounded-full transition-all duration-700 ${color}`} style={{ width: `${value}%` }} />
      </div>
    </div>
  )
}

const ChartCard = ({ title, subtitle, children, right }) => (
  <div className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm shadow-slate-200/40 dark:border-white/5 dark:bg-slate-900/60 dark:shadow-lg dark:shadow-black/20 dark:backdrop-blur">
    <div className="mb-4 flex items-start justify-between gap-4">
      <div>
        <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">{title}</h3>
        {subtitle && <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-500">{subtitle}</p>}
      </div>
      {right}
    </div>
    <div className="h-72 w-full">{children}</div>
  </div>
)

const EmptyChart = ({ label }) => (
  <div className="flex h-full w-full items-center justify-center rounded-xl border border-dashed border-slate-200 text-sm text-slate-400 dark:border-white/5 dark:text-slate-500">
    Waiting for {label}…
  </div>
)

// Tooltip (recharts injects via portal-like overlay; uses inline styles for theme)
const ChartTooltip = ({ active, payload, label, unit, isDark }) => {
  if (!active || !payload?.length) return null
  return (
    <div
      className="rounded-lg px-3 py-2 text-xs shadow-xl"
      style={{
        background: isDark ? 'rgba(2,6,23,0.96)' : 'rgba(255,255,255,0.98)',
        border: isDark ? '1px solid rgba(255,255,255,0.1)' : '1px solid rgb(226,232,240)',
        color: isDark ? '#e2e8f0' : '#0f172a',
      }}
    >
      <p className="mb-1 font-medium" style={{ color: isDark ? '#cbd5e1' : '#475569' }}>{fmtFullTime(label)}</p>
      {payload.map((p) => {
        const formatted = fmtNum(p.value, 1)
        return (
          <p key={p.dataKey} className="flex items-center gap-2 tabular-nums" style={{ color: p.color }}>
            <span className="inline-block h-2 w-2 rounded-full" style={{ background: p.color }} />
            <span style={{ color: isDark ? '#94a3b8' : '#64748b' }}>{p.name}:</span>
            <span className="font-medium" style={{ color: isDark ? '#f1f5f9' : '#0f172a' }}>
              {formatted != null ? `${formatted}${unit || ''}` : '—'}
            </span>
          </p>
        )
      })}
    </div>
  )
}

const SeriesChart = ({ data, range, series, unit, yDomain, palette, isDark }) => {
  const uid = useId().replace(/:/g, '')
  if (!data || data.length === 0) return <EmptyChart label={series[0]?.name?.toLowerCase() || 'data'} />
  return (
    <ResponsiveContainer width="100%" height="100%">
      <AreaChart data={data} margin={{ top: 8, right: 12, left: -8, bottom: 0 }}>
        <defs>
          {series.map((s) => (
            <linearGradient key={s.key} id={`grad-${uid}-${s.key}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%"   stopColor={s.color} stopOpacity={isDark ? 0.45 : 0.32} />
              <stop offset="100%" stopColor={s.color} stopOpacity={0} />
            </linearGradient>
          ))}
        </defs>
        <CartesianGrid stroke={palette.grid} vertical={false} />
        <XAxis dataKey="time" tickFormatter={(t) => fmtTick(t, range)} stroke={palette.axis} fontSize={11} tickLine={false} axisLine={false} minTickGap={48} />
        <YAxis stroke={palette.axis} fontSize={11} tickLine={false} axisLine={false} width={48} domain={yDomain || ['auto', 'auto']} tickFormatter={(v) => `${Math.round(v)}${unit || ''}`} />
        <Tooltip content={<ChartTooltip unit={unit} isDark={isDark} />} cursor={{ stroke: palette.cursor, strokeWidth: 1 }} />
        {series.map((s) => (
          <Area
            key={s.key}
            type="monotone"
            dataKey={s.key}
            name={s.name}
            stroke={s.color}
            strokeWidth={2}
            fill={`url(#grad-${uid}-${s.key})`}
            isAnimationActive={false}
            connectNulls
            dot={false}
            activeDot={{ r: 4, strokeWidth: 0, fill: s.color }}
          />
        ))}
      </AreaChart>
    </ResponsiveContainer>
  )
}

const VoltageChart = ({ data, range, nominalV, yDomain, palette, isDark }) => {
  const uid = useId().replace(/:/g, '')
  if (!data || data.length === 0) return <EmptyChart label="voltage" />
  return (
    <ResponsiveContainer width="100%" height="100%">
      <AreaChart data={data} margin={{ top: 8, right: 12, left: -8, bottom: 0 }}>
        <defs>
          <linearGradient id={`grad-${uid}-input`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%"   stopColor={palette.input} stopOpacity={isDark ? 0.35 : 0.25} />
            <stop offset="100%" stopColor={palette.input} stopOpacity={0} />
          </linearGradient>
          <linearGradient id={`grad-${uid}-output`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%"   stopColor={palette.output} stopOpacity={isDark ? 0.35 : 0.25} />
            <stop offset="100%" stopColor={palette.output} stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid stroke={palette.grid} vertical={false} />
        <XAxis dataKey="time" tickFormatter={(t) => fmtTick(t, range)} stroke={palette.axis} fontSize={11} tickLine={false} axisLine={false} minTickGap={48} />
        <YAxis stroke={palette.axis} fontSize={11} tickLine={false} axisLine={false} width={48} domain={yDomain} tickFormatter={(v) => `${Math.round(v)}V`} />
        <ReferenceLine y={nominalV} stroke={palette.refLine} strokeDasharray="3 3" />
        <Tooltip content={<ChartTooltip unit="V" isDark={isDark} />} cursor={{ stroke: palette.cursor, strokeWidth: 1 }} />
        <Area type="monotone" dataKey="input"  name="Input"  stroke={palette.input}  strokeWidth={2} fill={`url(#grad-${uid}-input)`}  connectNulls isAnimationActive={false} dot={false} activeDot={{ r: 4, strokeWidth: 0, fill: palette.input }} />
        <Area type="monotone" dataKey="output" name="Output" stroke={palette.output} strokeWidth={2} fill={`url(#grad-${uid}-output)`} connectNulls isAnimationActive={false} dot={false} activeDot={{ r: 4, strokeWidth: 0, fill: palette.output }} />
      </AreaChart>
    </ResponsiveContainer>
  )
}

// ---------- pricing ----------

const PRICE_STORAGE_KEY = 'ups.priceRateKwh'
const DEFAULT_RATE = 0.12

const usePriceRate = () => {
  const [rate, setRate] = useState(() => {
    try {
      const raw = localStorage.getItem(PRICE_STORAGE_KEY)
      const n = raw == null ? NaN : Number(raw)
      return Number.isFinite(n) && n >= 0 ? n : DEFAULT_RATE
    } catch { return DEFAULT_RATE }
  })
  const update = useCallback((next) => {
    setRate(next)
    try { localStorage.setItem(PRICE_STORAGE_KEY, String(next)) } catch { /* ignore */ }
  }, [])
  return [rate, update]
}

const fmtUSD = (n, decimals = 2) => {
  if (n == null || !Number.isFinite(n)) return '—'
  return `$${n.toFixed(decimals)}`
}

const RANGE_LABELS = { '1h': '1 hour', '6h': '6 hours', '24h': '24 hours', '7d': '7 days' }

// Trapezoidal integration of watts vs. time → { kwh, hours }.
// To avoid counting real outages as continuous draw, we cap any single gap
// at ~3× the median sample interval (with a 1h floor and 1d ceiling). This
// adapts to whatever bucket size the backend chose for the selected range,
// so 7D (2h buckets) and 1H (10s buckets) both integrate honestly.
const integrateKwh = (powerData) => {
  if (!powerData || powerData.length < 2) return null

  const deltas = []
  for (let i = 1; i < powerData.length; i++) {
    const t1 = new Date(powerData[i - 1].time).getTime()
    const t2 = new Date(powerData[i].time).getTime()
    if (Number.isFinite(t1) && Number.isFinite(t2) && t2 > t1) deltas.push((t2 - t1) / 1000)
  }
  if (deltas.length === 0) return null
  const sorted = [...deltas].sort((x, y) => x - y)
  const median = sorted[Math.floor(sorted.length / 2)]
  const maxGapSec = Math.min(86400, Math.max(3600, median * 3))

  let wh = 0
  let seconds = 0
  for (let i = 1; i < powerData.length; i++) {
    const a = powerData[i - 1], b = powerData[i]
    if (a?.power == null || b?.power == null) continue
    const t1 = new Date(a.time).getTime()
    const t2 = new Date(b.time).getTime()
    if (!Number.isFinite(t1) || !Number.isFinite(t2) || t2 <= t1) continue
    const dtSec = Math.min((t2 - t1) / 1000, maxGapSec)
    wh += ((a.power + b.power) / 2) * (dtSec / 3600)
    seconds += dtSec
  }
  if (seconds === 0) return null
  return { kwh: wh / 1000, hours: seconds / 3600 }
}

const PricingCard = ({ rate, onChange, powerData, range }) => {
  // Draft string keeps the input usable (allowing "", "0.", etc.) without
  // clobbering the parent state until the value is a real number. Only synced
  // from `rate` at mount; rate only ever changes from this very input.
  const [draft, setDraft] = useState(String(rate))

  const consumed = useMemo(() => integrateKwh(powerData), [powerData])
  const consumedKwh = consumed?.kwh ?? null
  const consumedCost = consumedKwh != null ? consumedKwh * rate : null
  const rangeLabel = RANGE_LABELS[range] || range

  // Projections derive from the AVERAGE power over the selected range so
  // changing range always produces a predictable, consistent change. (Using
  // live current draw made projections jitter every poll regardless of range.)
  const avgW = consumed && consumed.hours > 0 ? (consumed.kwh * 1000) / consumed.hours : null
  const avgKw = avgW != null ? avgW / 1000 : null
  const hourly  = avgKw != null ? avgKw * rate : null
  const daily   = hourly != null ? hourly * 24 : null
  const monthly = hourly != null ? hourly * 24 * 30 : null

  const commit = (v) => {
    const n = Number(v)
    if (Number.isFinite(n) && n >= 0) onChange(n)
    else setDraft(String(rate))
  }

  return (
    <div className="rounded-2xl border border-slate-200/80 bg-white p-5 shadow-sm shadow-slate-200/40 dark:border-white/5 dark:bg-slate-900/60 dark:shadow-lg dark:shadow-black/20 dark:backdrop-blur">
      <div className="mb-4 flex items-start justify-between gap-4">
        <div>
          <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">Energy Cost</h3>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-500">Actual usage & projections</p>
        </div>
      </div>

      <label className="block">
        <span className="text-xs font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
          Rate ($/kWh)
        </span>
        <div className="mt-2 flex items-center gap-2">
          <div className="relative flex-1">
            <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-slate-400 dark:text-slate-500">$</span>
            <input
              type="number"
              inputMode="decimal"
              step="0.001"
              min="0"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={(e) => commit(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
              className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-7 pr-3 text-sm tabular-nums text-slate-900 shadow-sm outline-none ring-cyan-500/40 focus:ring-2 dark:border-white/10 dark:bg-slate-950/40 dark:text-slate-100"
            />
          </div>
          <span className="text-xs text-slate-500 dark:text-slate-500">per kWh</span>
        </div>
      </label>

      {/* Actual usage over the selected range */}
      <div className="mt-5">
        <p className="mb-2 text-xs font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
          Consumed · last {rangeLabel}
        </p>
        <div className="flex items-stretch gap-3">
          <div className="flex-1 rounded-lg border border-cyan-500/20 bg-cyan-500/5 px-3 py-2.5 dark:border-cyan-400/20 dark:bg-cyan-400/[0.06]">
            <div className="text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400">Energy</div>
            <div className="mt-0.5 text-xl font-semibold tabular-nums text-cyan-700 dark:text-cyan-300">
              {consumedKwh != null ? `${consumedKwh.toFixed(consumedKwh < 1 ? 3 : 2)} kWh` : '—'}
            </div>
          </div>
          <div className="flex-1 rounded-lg border border-emerald-500/20 bg-emerald-500/5 px-3 py-2.5 dark:border-emerald-400/20 dark:bg-emerald-400/[0.06]">
            <div className="text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400">Cost</div>
            <div className="mt-0.5 text-xl font-semibold tabular-nums text-emerald-700 dark:text-emerald-300">
              {fmtUSD(consumedCost, consumedCost != null && consumedCost < 1 ? 3 : 2)}
            </div>
          </div>
        </div>
      </div>

      {/* Forward-looking projections from average draw over the selected range */}
      <div className="mt-5">
        <p className="mb-2 text-xs font-medium uppercase tracking-wider text-slate-500 dark:text-slate-400">
          Projected · at {avgW != null ? `${fmtNum(avgW, 0)}W` : '—'} avg over last {rangeLabel}
        </p>
        <div className="grid grid-cols-3 gap-3 text-sm">
          {[
            ['Hour',  fmtUSD(hourly, 4)],
            ['Day',   fmtUSD(daily, 2)],
            ['Month', fmtUSD(monthly, 2)],
          ].map(([k, v]) => (
            <div key={k} className="flex flex-col rounded-lg border border-slate-200/60 bg-slate-50 px-3 py-2 dark:border-transparent dark:bg-white/[0.03]">
              <span className="text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-500">{k}</span>
              <span className="mt-0.5 font-medium tabular-nums text-slate-900 dark:text-slate-200">{v}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

const RangeSelector = ({ value, onChange }) => (
  <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 text-xs dark:border-white/5 dark:bg-slate-950/40">
    {RANGES.map((r) => (
      <button
        key={r.value}
        onClick={() => onChange(r.value)}
        className={`rounded-md px-3 py-1.5 font-medium transition ${
          value === r.value
            ? 'bg-cyan-500/15 text-cyan-700 ring-1 ring-cyan-500/30 dark:text-cyan-200 dark:ring-cyan-400/30'
            : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
        }`}
      >
        {r.label}
      </button>
    ))}
  </div>
)

// ---------- app ----------

export default function App() {
  const { theme, toggleTheme } = useTheme()
  const isDark = theme === 'dark'
  const palette = useMemo(() => chartPalette(isDark), [isDark])

  const [status, setStatus] = useState(null)
  const [powerData, setPowerData] = useState([])
  const [voltageData, setVoltageData] = useState([])
  const [batteryData, setBatteryData] = useState([])
  const [range, setRange] = useState('24h')
  const [priceRate, setPriceRate] = usePriceRate()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [lastUpdated, setLastUpdated] = useState(null)
  const refreshTimer = useRef(null)

  const fetchData = useCallback(async (selectedRange) => {
    const r = selectedRange || range

    // Try a request up to `attempts` times with a tiny backoff. The backend
    // background warmer keeps cache hot, but a transient proxy hiccup or
    // an SSH ControlMaster setup can still drop one request — retry covers it.
    const tryGet = async (url, params, attempts = 2) => {
      let lastErr
      for (let i = 0; i < attempts; i++) {
        try { return await http.get(url, { params }) }
        catch (err) {
          lastErr = err
          if (i < attempts - 1) await new Promise((res) => setTimeout(res, 400))
        }
      }
      throw lastErr
    }

    const [statusRes, chartsRes] = await Promise.allSettled([
      tryGet('/status'),
      tryGet('/charts', { range: r }),
    ])

    let anyOk = false

    if (statusRes.status === 'fulfilled') {
      setStatus(statusRes.value.data)
      anyOk = true
    }

    if (chartsRes.status === 'fulfilled') {
      const d = chartsRes.value.data
      setPowerData((d.power || []).map((p) => ({ time: p.time, power: p.value })))
      setBatteryData((d.battery || []).map((p) => ({ time: p.time, battery: p.value })))
      setVoltageData(d.voltage || [])
      anyOk = true
    }

    if (!anyOk) {
      console.error(statusRes.reason, chartsRes.reason)
      setError('Failed to reach UPS API')
    } else {
      setError(null)
      setLastUpdated(new Date())
    }
    setLoading(false)
  }, [range])

  useEffect(() => {
    setLoading(true)
    fetchData(range)
    clearInterval(refreshTimer.current)
    refreshTimer.current = setInterval(() => fetchData(range), 30000)
    return () => clearInterval(refreshTimer.current)
  }, [range, fetchData])

  const m = status?.metrics || {}
  const load = m.load_percent
  const power = m.real_power
  const nominal = m.nominal_power || 600
  const battery = m['battery.charge']
  const vin = m['input.voltage']
  const vout = m['output.voltage']
  const timeLeft = status?.time_left_hours
  const nominalV = m.nominal_input_voltage || 120

  const voltageDomain = useMemo(() => {
    const pad = 15
    return [nominalV - pad, nominalV + pad]
  }, [nominalV])

  return (
    <div className="min-h-screen bg-gradient-to-br from-white via-slate-50 to-cyan-50/40 text-slate-900 dark:bg-slate-950 dark:bg-none dark:text-slate-100">
      {/* Ambient backdrop — soft pastels for light, vivid glow for dark */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden">
        <div className="absolute -top-40 left-1/2 h-96 w-[60rem] -translate-x-1/2 rounded-full bg-cyan-300/20 blur-3xl dark:bg-cyan-500/10" />
        <div className="absolute -bottom-40 right-1/4 h-96 w-[40rem] rounded-full bg-violet-300/20 blur-3xl dark:bg-violet-500/10" />
      </div>

      <div className="relative mx-auto max-w-7xl px-6 py-8">
        {/* Header */}
        <header className="mb-8 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">UPS Monitor</h1>
            <p className="text-xs text-slate-500 dark:text-slate-500">CyberPower CP1000AVRLCDa</p>
          </div>
          <div className="flex items-center gap-3">
            {error && (
              <span className="rounded-md bg-rose-500/10 px-2.5 py-1 text-xs text-rose-700 ring-1 ring-rose-500/30 dark:text-rose-300 dark:ring-rose-400/30">
                {error}
              </span>
            )}
            {status?.stale && (
              <span
                title={`Last successful read ${status.age_sec}s ago`}
                className="rounded-md bg-amber-500/10 px-2.5 py-1 text-xs text-amber-700 ring-1 ring-amber-500/30 dark:text-amber-300 dark:ring-amber-400/30"
              >
                Stale ({status.age_sec}s)
              </span>
            )}
            {lastUpdated && !error && (
              <span className="hidden text-xs text-slate-500 sm:inline dark:text-slate-500">
                Updated {lastUpdated.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}
              </span>
            )}
            <StatusPill status={status?.status} />
            <ThemeToggle theme={theme} onToggle={toggleTheme} />
          </div>
        </header>

        {/* Stat grid */}
        <section className="mb-6 grid grid-cols-2 gap-4 lg:grid-cols-4">
          <StatCard label="Battery"    value={fmtNum(battery, 0)}  suffix="%" sub={battery >= 100 ? 'Fully charged' : 'Charging'} accent="emerald">
            <LoadBar pct={battery} invert />
          </StatCard>
          <StatCard label="Power Draw" value={fmtNum(power, 0)}    suffix="W" sub={`of ${nominal}W capacity`} accent="cyan">
            <LoadBar pct={power && nominal ? (power / nominal) * 100 : 0} />
          </StatCard>
          <StatCard label="Load"       value={fmtNum(load, 0)}     suffix="%" sub={vout != null ? `Output ${fmtNum(vout, 0)}V` : '—'} accent="violet" />
          <StatCard label="Runtime"    value={fmtNum(timeLeft, 1)} suffix="h" sub={vin != null ? `Input ${fmtNum(vin, 0)}V` : '—'}  accent="amber" />
        </section>

        {/* Range selector */}
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-sm font-medium uppercase tracking-wider text-slate-500 dark:text-slate-500">Trends</h2>
          <RangeSelector value={range} onChange={setRange} />
        </div>

        {/* Charts */}
        <section className="grid grid-cols-1 gap-5 lg:grid-cols-2">
          <ChartCard title="Power Draw" subtitle="Real power consumption (W)">
            <SeriesChart
              data={powerData}
              range={range}
              unit="W"
              palette={palette}
              isDark={isDark}
              series={[{ key: 'power', name: 'Power', color: palette.power }]}
            />
          </ChartCard>

          <ChartCard title="Battery Charge" subtitle="State of charge (%)">
            <SeriesChart
              data={batteryData}
              range={range}
              unit="%"
              yDomain={[0, 105]}
              palette={palette}
              isDark={isDark}
              series={[{ key: 'battery', name: 'Battery', color: palette.battery }]}
            />
          </ChartCard>

          <ChartCard title="Line Voltage" subtitle={`Input vs. output (V) · nominal ${nominalV}V`}>
            <VoltageChart
              data={voltageData}
              range={range}
              nominalV={nominalV}
              yDomain={voltageDomain}
              palette={palette}
              isDark={isDark}
            />
          </ChartCard>

          <PricingCard
            rate={priceRate}
            onChange={setPriceRate}
            powerData={powerData}
            range={range}
          />

          <ChartCard title="System Info" subtitle="Static configuration">
            <div className="grid h-full grid-cols-2 gap-3 overflow-y-auto pr-1 text-sm">
              {[
                ['Firmware',          m.firmware],
                ['Battery Voltage',   fmtNum(m['battery.voltage'], 1) && `${fmtNum(m['battery.voltage'], 1)}V`],
                ['Nominal Battery',   fmtNum(m.nominal_battery_voltage, 0) && `${fmtNum(m.nominal_battery_voltage, 0)}V`],
                ['Nominal Input',     fmtNum(m.nominal_input_voltage, 0) && `${fmtNum(m.nominal_input_voltage, 0)}V`],
                ['Nominal Power',     fmtNum(m.nominal_power, 0) && `${fmtNum(m.nominal_power, 0)}W`],
                ['Headroom',          fmtNum(status?.headroom, 0) && `${fmtNum(status.headroom, 0)}W`],
                ['Transfer Low',      fmtNum(m.input_transfer_low, 0) && `${fmtNum(m.input_transfer_low, 0)}V`],
                ['Transfer High',     fmtNum(m.input_transfer_high, 0) && `${fmtNum(m.input_transfer_high, 0)}V`],
                ['Shutdown Delay',    fmtNum(m['ups.delay.shutdown'], 0) && `${fmtNum(m['ups.delay.shutdown'], 0)}s`],
                ['Start Delay',       fmtNum(m['ups.delay.start'], 0) && `${fmtNum(m['ups.delay.start'], 0)}s`],
                ['Raw Status',        status?.status_raw],
              ].map(([k, v]) => (
                <div key={k} className="flex items-center justify-between rounded-lg border border-slate-200/60 bg-slate-50 px-3 py-2 dark:border-transparent dark:bg-white/[0.03]">
                  <span className="text-xs uppercase tracking-wider text-slate-500 dark:text-slate-500">{k}</span>
                  <span className="font-medium tabular-nums text-slate-900 dark:text-slate-200">{v ?? '—'}</span>
                </div>
              ))}
            </div>
          </ChartCard>
        </section>

        {loading && (
          <div className="fixed bottom-6 right-6 flex items-center gap-2 rounded-full bg-white px-4 py-2 text-xs text-slate-700 shadow-xl ring-1 ring-slate-200 dark:bg-slate-900/90 dark:text-slate-300 dark:ring-white/10 dark:backdrop-blur">
            <span className="h-2 w-2 animate-pulse rounded-full bg-cyan-500" />
            Loading…
          </div>
        )}
      </div>
    </div>
  )
}
