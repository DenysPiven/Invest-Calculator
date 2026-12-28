import Analytics from './AnalyticsPanel'
import { truncateChart } from './analytics'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  assetUrl,
  buildChartFromIbkrCsv,
  CHART_COLORS_BY_THEME,
  CHART_LABELS,
  colorFor,
  invalidatePricesCache,
  seriesKeys,
  type ChartData,
  type UiTheme,
} from './ibkr'
import {
  CLASSIC_ID,
  deletePortfolio,
  ensureClassic,
  fingerprintFromChart,
  layoutFor,
  loadStore,
  nameFromFile,
  saveStore,
  setActive,
  updateDraftPositions,
  updateFees,
  updatePortfolioChart,
  updateSavedPositions,
  upsertUpload,
  type PortfolioStore,
  type PosMap,
  type StoredPortfolio,
} from './portfolios'

type Buy = {
  id: string
  date: string
  sym: string
  y: number
  eur: number
  label: string
  lx: number
  ly: number
}

const DEFAULT_LABELS = CHART_LABELS
const THEME_KEY = 'ic-theme'
const FEES_KEY = 'ic-show-fees'

/** Chart / export palettes — keep in sync with index.css theme tokens */
const CHART_UI_BY_THEME = {
  dark: {
    bg: '#0e141c',
    fg: '#e9eef5',
    muted: '#93a1b3',
    grid: '#243142',
    zero: '#5c6b7e',
    chip: '#18212c',
    markerStroke: '#0e141c',
    fees: '#f472b6',
  },
  light: {
    bg: '#f7f3ea',
    fg: '#1c1917',
    muted: '#57534e',
    grid: '#cfc8bb',
    zero: '#888888',
    chip: '#ffffff',
    markerStroke: '#ffffff',
    fees: '#be185d',
  },
} as const

function readStoredTheme(): UiTheme {
  try {
    const t = localStorage.getItem(THEME_KEY)
    if (t === 'light' || t === 'dark') return t
  } catch {
    /* ignore */
  }
  return 'dark'
}

function readShowFees(): boolean {
  try {
    return localStorage.getItem(FEES_KEY) === '1'
  } catch {
    return false
  }
}

/** Factory layout for the synthetic Classic demo (not a real portfolio). */
const FACTORY_POS: PosMap = {
  'VOO-2026-02-27': { lx: 1772219520000, ly: 14 },
  'VOO-2026-03-16': { lx: 1773688320000, ly: 20.25 },
  'QQQ-2026-04-13': { lx: 1776107520000, ly: 14 },
  'VOO-2026-05-07': { lx: 1778181120000, ly: 138.83 },
  'SMH-2026-06-01': { lx: 1780341120000, ly: 14 },
  'VOO-2026-06-26': { lx: 1782501120000, ly: 241.67 },
  'QQQ-2026-07-20': { lx: 1784574720000, ly: 105.86 },
  'SMH-2026-08-13': { lx: 1786648320000, ly: 3.62 },
  'VOO-2026-08-31': { lx: 1788203520000, ly: 368.25 },
  'QQQ-2026-09-17': { lx: 1789672320000, ly: 144.92 },
  'SMH-2026-10-01': { lx: 1790881920000, ly: 80.52 },
}

function labelsToPosMap(...groups: Buy[][]): PosMap {
  const out: PosMap = {}
  for (const group of groups) {
    for (const b of group) out[b.id] = { lx: b.lx, ly: b.ly }
  }
  return out
}

const W = 1100
const H = 640
const M = { top: 48, right: 130, bottom: 48, left: 56 }
const PLOT_W = W - M.left - M.right
const PLOT_H = H - M.top - M.bottom
const EXPORT_SCALE = 3

function parseDay(s: string) {
  return new Date(s + 'T00:00:00').getTime()
}

const DAY_MS = 86400000

/** Quick time-range presets (chart view only; numbers stay all-time). */
const RANGES: { label: string; months: number | null }[] = [
  { label: '1M', months: 1 },
  { label: '3M', months: 3 },
  { label: '6M', months: 6 },
  { label: '1Y', months: 12 },
  { label: 'All', months: null },
]

/** Short leader-line label layout with light collision avoidance. */
function fallbackBuys(raw: ChartData['buys']): Buy[] {
  if (!raw.length) return []

  const yGap = 24
  const placed: { lx: number; ly: number; w: number }[] = []

  const labelHalfWidthMs = (label: string) =>
    Math.max(label.length * 0.28, 3.2) * DAY_MS

  const overlaps = (lx: number, ly: number, label: string) => {
    const w = labelHalfWidthMs(label)
    return placed.some(
      (p) => Math.abs(lx - p.lx) < (w + p.w) * 0.7 && Math.abs(ly - p.ly) < yGap,
    )
  }

  // Prefer nearby slots so leader lines stay short (~1–2 days, ~12–28€).
  const slotsFor = (t: number, y: number, preferUp: boolean): [number, number][] => {
    const xs = [0.8, 1.3, 1.8, -0.8, 2.2, -1.3]
    const primary = preferUp ? [14, 22, 30] : [-14, -22, -30]
    const secondary = preferUp ? [-14, -22, -30] : [14, 22, 30]
    const ys = [...primary, ...secondary, preferUp ? 40 : -40, preferUp ? -40 : 40]
    const out: [number, number][] = []
    for (const dy of ys) {
      for (const dx of xs) {
        out.push([t + dx * DAY_MS, y + dy])
      }
    }
    return out
  }

  const ordered = [...raw].sort(
    (a, b) => a.date.localeCompare(b.date) || a.sym.localeCompare(b.sym),
  )
  const byId = new Map<string, Buy>()

  for (let i = 0; i < ordered.length; i++) {
    const b = ordered[i]
    const t = parseDay(b.date)
    // Alternate side among buys close in time so clusters don't stack one way
    const nearIdx = ordered
      .slice(0, i)
      .filter((o) => Math.abs(parseDay(o.date) - t) < 12 * DAY_MS).length
    const preferUp = nearIdx % 2 === 0
    const slots = slotsFor(t, b.y, preferUp)
    let chosen = slots[0]
    for (const s of slots) {
      if (!overlaps(s[0], s[1], b.label)) {
        chosen = s
        break
      }
    }
    // Last resort: keep it close, nudge vertically in small steps
    if (overlaps(chosen[0], chosen[1], b.label)) {
      for (let k = 1; k <= 10; k++) {
        const ly = b.y + (k % 2 === 0 ? 1 : -1) * (16 + k * 10)
        const lx = t + 1.2 * DAY_MS
        if (!overlaps(lx, ly, b.label)) {
          chosen = [lx, ly]
          break
        }
      }
    }
    placed.push({
      lx: chosen[0],
      ly: chosen[1],
      w: labelHalfWidthMs(b.label),
    })
    byId.set(b.id, { ...b, lx: chosen[0], ly: chosen[1] })
  }

  return raw.map((b) => byId.get(b.id)!)
}

function applyPositions(raw: ChartData['buys'], pos: PosMap | null): Buy[] {
  const base = fallbackBuys(raw)
  if (!pos || !Object.keys(pos).length) return base
  return base.map((b) => {
    const p = pos[b.id]
    return p ? { ...b, lx: p.lx, ly: p.ly } : b
  })
}

function fmtEnd(v: number) {
  const sign = v >= 0 ? '+' : ''
  return `${sign}${Math.round(v)}€`
}

function fmtPct(earn: number, invested: number) {
  if (!(invested > 0) || !Number.isFinite(earn)) return ''
  const pct = (earn / invested) * 100
  const sign = pct >= 0 ? '+' : '-'
  const abs = Math.abs(pct)
  const body = abs >= 10 ? abs.toFixed(0) : abs.toFixed(1)
  return `${sign}${body}%`
}

function fmtEur(v: number) {
  return `€${Math.round(v)}`
}

/** Total EUR invested per series key (from buy points / statement funding). */
function investedBySeries(data: ChartData): Record<string, number> {
  const bySym: Record<string, number> = {}
  for (const b of data.buys ?? []) {
    bySym[b.sym] = (bySym[b.sym] ?? 0) + b.eur
  }
  const fromBuys = Object.values(bySym).reduce((s, v) => s + v, 0)
  // New charts (cashEur set): idle cash is fully outside the math — TOTAL
  // “in” is what actually went into shares, so cash neither shows as a loss
  // nor dilutes the %. Legacy charts: net deposits from the statement.
  const total =
    data.cashEur != null
      ? fromBuys
      : data.fundingEur != null && data.fundingEur > 0
        ? data.fundingEur
        : fromBuys

  // Legacy charts (no cashEur): per-ticker “in” was scaled to funding.
  // New charts: “in” = real share cost everywhere; idle cash shown apart.
  if (
    data.cashEur == null &&
    total > 0 &&
    fromBuys > 0 &&
    Math.abs(total - fromBuys) > 0.005
  ) {
    const scale = total / fromBuys
    const keys = Object.keys(bySym)
    let sum = 0
    for (const k of keys) {
      const v = Math.round(bySym[k]! * scale * 100) / 100
      bySym[k] = v
      sum += v
    }
    if (keys.length) {
      const last = keys[keys.length - 1]!
      bySym[last] =
        Math.round((bySym[last]! + (total - sum)) * 100) / 100
    }
  }

  return {
    ...bySym,
    TOTAL: total,
    // Same cash, redirected into the baseline ticker.
    ALL_VOO: total,
  }
}

function normalizeChart(d: ChartData): ChartData {
  const tickers =
    d.tickers?.length
      ? d.tickers
      : Object.keys(d.series).filter((k) => k !== 'TOTAL' && k !== 'ALL_VOO')
  const baseline =
    d.baseline || (tickers.includes('VOO') ? 'VOO' : tickers[0] || 'VOO')
  const colors: Record<string, string> = { ...d.colors }
  const labels: Record<string, string> = {
    ...d.labels,
    ...CHART_LABELS,
    TOTAL: d.labels?.TOTAL ?? CHART_LABELS.TOTAL ?? 'TOTAL',
    ALL_VOO:
      d.labels?.ALL_VOO ??
      CHART_LABELS.ALL_VOO ??
      `if all → ${baseline}`,
  }
  tickers.forEach((t, i) => {
    colors[t] = colors[t] ?? colorFor(t, i, 'dark')
    labels[t] = labels[t] ?? t
  })
  colors.TOTAL = colors.TOTAL ?? colorFor('TOTAL', 0, 'dark')
  colors.ALL_VOO = colors.ALL_VOO ?? colorFor('ALL_VOO', 0, 'dark')
  const deltaAllVoo =
    d.deltaAllVoo ??
    (d.series.ALL_VOO && d.series.TOTAL
      ? d.series.ALL_VOO[d.series.ALL_VOO.length - 1]! -
        d.series.TOTAL[d.series.TOTAL.length - 1]!
      : 0)
  // The “if all → VOO” counterfactual is no longer shown anywhere.
  const { ALL_VOO: _drop, ...series } = d.series
  return {
    ...d,
    series,
    tickers,
    baseline,
    deltaAllVoo,
    colors,
    labels,
  }
}

export default function App() {
  const [data, setData] = useState<ChartData | null>(null)
  const [classicChart, setClassicChart] = useState<ChartData | null>(null)
  const [buys, setBuys] = useState<Buy[]>([])
  const [divLabels, setDivLabels] = useState<Buy[]>([])
  const [active, setActiveLabel] = useState<string | null>(null)
  const [statusMsg, setStatusMsg] = useState('')
  const [busy, setBusy] = useState(false)
  const [showLabels, setShowLabels] = useState(true)
  const [incognito, setIncognito] = useState(false)
  const [theme, setTheme] = useState<UiTheme>(() => readStoredTheme())
  const [showFees, setShowFees] = useState(readShowFees)
  const [saveFlash, setSaveFlash] = useState(false)
  /** Time-machine cursor: index into data.dates; null = today. */
  const [cursor, setCursor] = useState<number | null>(null)
  /** Zoomed time window (ms); null = whole history. */
  const [win, setWin] = useState<{ start: number; end: number } | null>(null)
  const pointersRef = useRef(new Map<number, number>())
  const panRef = useRef<
    | { kind: 'pan'; x0: number; start: number; end: number }
    | { kind: 'pinch'; d0: number; mid: number; start: number; end: number }
    | null
  >(null)
  const wheelRef = useRef<((e: WheelEvent) => void) | null>(null)
  const saveFlashTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [store, setStore] = useState<PortfolioStore>(() => loadStore())
  const [visible, setVisible] = useState<Record<string, boolean>>({})
  const fileRef = useRef<HTMLInputElement | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const buysRef = useRef<Buy[]>([])
  const divsRef = useRef<Buy[]>([])
  const storeRef = useRef(store)
  const saveGen = useRef(0)
  const didAutoRefresh = useRef(false)
  const dragRef = useRef<{
    id: string
    startX: number
    startY: number
    origLx: number
    origLy: number
  } | null>(null)
  const chartUi = CHART_UI_BY_THEME[theme]
  const themeColors = CHART_COLORS_BY_THEME[theme]

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    try {
      localStorage.setItem(THEME_KEY, theme)
    } catch {
      /* ignore */
    }
    const themeColor = document.querySelector('meta[name="theme-color"]')
    if (themeColor) {
      themeColor.setAttribute(
        'content',
        theme === 'dark' ? '#0b0e12' : '#e8e2d6',
      )
    }
    const scheme = document.querySelector('meta[name="color-scheme"]')
    if (scheme) scheme.setAttribute('content', theme)
  }, [theme])

  const seriesColor = useCallback(
    (sym: string, index = 0) =>
      themeColors[sym] ?? colorFor(sym, index, theme),
    [theme, themeColors],
  )

  useEffect(() => {
    storeRef.current = store
  }, [store])

  useEffect(() => {
    buysRef.current = buys
  }, [buys])

  useEffect(() => {
    divsRef.current = divLabels
  }, [divLabels])

  const commitStore = useCallback((next: PortfolioStore) => {
    storeRef.current = next
    saveStore(next)
    setStore(next)
  }, [])

  const showPortfolio = useCallback(
    (chart: ChartData, positions: PosMap | null) => {
      const normalized = normalizeChart(chart)
      setData(normalized)
      setCursor(null)
      setWin(null)
      setVisible((prev) => {
        const next: Record<string, boolean> = {}
        for (const k of seriesKeys(normalized)) {
          // “if all → VOO” is opt-in; everything else starts visible.
          next[k] = prev[k] ?? k !== 'ALL_VOO'
        }
        return next
      })
      const pos =
        positions && Object.keys(positions).length ? positions : null
      // Layout buys + div labels together so they don't overlap by default
      const buyIds = new Set(normalized.buys.map((b) => b.id))
      const laid = applyPositions(
        [...normalized.buys, ...(normalized.divs ?? [])],
        pos,
      )
      const nextBuys = laid.filter((b) => buyIds.has(b.id))
      const nextDivs = laid.filter((b) => !buyIds.has(b.id))
      buysRef.current = nextBuys
      divsRef.current = nextDivs
      setBuys(nextBuys)
      setDivLabels(nextDivs)
    },
    [],
  )

  const toggleSeries = (sym: string) => {
    setVisible((v) => ({ ...v, [sym]: !v[sym] }))
  }

  useEffect(() => {
    const bust = `?t=${Date.now()}`
    Promise.all([
      fetch(`${assetUrl('chart_data.json')}${bust}`).then(
        (r) => r.json() as Promise<ChartData>,
      ),
      fetch(`${assetUrl('default_positions.json')}${bust}`)
        .then((r) => r.json() as Promise<{ buys: PosMap }>)
        .catch(() => ({ buys: {} as PosMap })),
    ])
      .then(([d, def]) => {
        const classic = normalizeChart(d)
        setClassicChart(classic)
        const factoryOrDefault =
          def.buys && Object.keys(def.buys).length ? def.buys : FACTORY_POS
        const initial = loadStore()
        const savedClassic = initial.items.find((i) => i.id === CLASSIC_ID)
        const classicSeed =
          savedClassic && Object.keys(savedClassic.positions).length
            ? savedClassic.positions
            : factoryOrDefault
        const withClassic = ensureClassic(initial, fingerprintFromChart(classic), {
          asOf: classic.asOf,
          buysCount: classic.buys.length,
          positions: classicSeed,
        })
        // First-time classic: seed Save snapshot to factory layout
        const classicItem = withClassic.items.find((i) => i.id === CLASSIC_ID)!
        const seeded =
          Object.keys(classicItem.positions).length === 0
            ? {
                ...withClassic,
                items: withClassic.items.map((i) =>
                  i.id === CLASSIC_ID
                    ? {
                        ...i,
                        positions: factoryOrDefault,
                        draftPositions: factoryOrDefault,
                      }
                    : i,
                ),
              }
            : withClassic
        saveStore(seeded)
        setStore(seeded)
        storeRef.current = seeded

        const activeItem =
          seeded.items.find((i) => i.id === seeded.activeId) ??
          seeded.items.find((i) => i.id === CLASSIC_ID)!

        if (activeItem.kind === 'upload' && activeItem.chart) {
          showPortfolio(activeItem.chart, layoutFor(activeItem))
        } else {
          showPortfolio(classic, layoutFor(activeItem))
        }
        localStorage.removeItem('ibkr-label-positions-v1')
        localStorage.removeItem('ibkr-label-positions-v2')
        localStorage.removeItem('ibkr-portfolios-v2')
      })
      .catch((e) => setStatusMsg(`Failed to load demo data: ${e}`))
  }, [showPortfolio])

  const onUpload = async (file: File | null) => {
    if (!file) return
    setBusy(true)
    setStatusMsg(`Reading ${file.name}…`)
    try {
      const text = await file.text()
      setStatusMsg('Building chart from prices…')
      invalidatePricesCache()
      const chart = await buildChartFromIbkrCsv(text)
      const normalized = normalizeChart(chart)
      const laid = applyPositions(
        [...normalized.buys, ...(normalized.divs ?? [])],
        null,
      )
      const positions = labelsToPosMap(laid)
      const { store: next, id } = upsertUpload(storeRef.current, {
        name: nameFromFile(file.name),
        chart: normalized,
        positions,
        csvText: text,
      })
      commitStore(next)
      const item = next.items.find((i) => i.id === id)!
      if (item.kind === 'classic' && classicChart) {
        showPortfolio(classicChart, layoutFor(item))
      } else if (item.chart) {
        showPortfolio(item.chart, layoutFor(item))
      } else {
        showPortfolio(normalized, layoutFor(item))
      }
      setStatusMsg('')
    } catch (e) {
      setStatusMsg(`Upload failed: ${e instanceof Error ? e.message : e}`)
    } finally {
      setBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const refreshToToday = useCallback(async () => {
    const item = storeRef.current.items.find(
      (i) => i.id === storeRef.current.activeId,
    )
    if (!item) return
    setBusy(true)
    setStatusMsg('Updating prices to today…')
    try {
      invalidatePricesCache()
      // Keep current label layout across rebuild
      const draft = updateDraftPositions(
        storeRef.current,
        item.id,
        labelsToPosMap(buysRef.current, divsRef.current),
      )
      commitStore(draft)

      if (item.kind === 'classic') {
        const bust = `?t=${Date.now()}`
        const raw = (await fetch(
          `${assetUrl('chart_data.json')}${bust}`,
        ).then((r) => r.json())) as ChartData
        const classic = normalizeChart(raw)
        setClassicChart(classic)
        const withMeta = {
          ...storeRef.current,
          items: storeRef.current.items.map((i) =>
            i.id === CLASSIC_ID
              ? {
                  ...i,
                  asOf: classic.asOf,
                  buysCount: classic.buys.length,
                  fingerprint: fingerprintFromChart(classic),
                }
              : i,
          ),
        }
        commitStore(withMeta)
        const classicItem = withMeta.items.find((i) => i.id === CLASSIC_ID)
        showPortfolio(classic, layoutFor(classicItem) || FACTORY_POS)
        setStatusMsg('')
        return
      }

      if (!item.csvText) {
        setStatusMsg(
          'Re-upload this CSV once — then Refresh can rebuild to today.',
        )
        return
      }

      const chart = normalizeChart(await buildChartFromIbkrCsv(item.csvText))
      const next = updatePortfolioChart(storeRef.current, item.id, chart)
      commitStore(next)
      const fresh = next.items.find((i) => i.id === item.id)
      showPortfolio(chart, layoutFor(fresh))
      setStatusMsg('')
    } catch (e) {
      setStatusMsg(`Refresh failed: ${e instanceof Error ? e.message : e}`)
    } finally {
      setBusy(false)
    }
  }, [commitStore, showPortfolio])

  // One-shot per page load: rebuild the active upload with the latest prices.
  useEffect(() => {
    if (didAutoRefresh.current || !data || busy) return
    const item = store.items.find((i) => i.id === store.activeId)
    if (!item || item.kind !== 'upload' || !item.csvText) return
    // Always rebuild on load: the price cache is refreshed intraday by CI,
    // so a chart built earlier (even today) can already be stale. This also
    // migrates older saved charts (e.g. ones without cashEur).
    didAutoRefresh.current = true
    void refreshToToday()
  }, [data, store, busy, refreshToToday])

  const selectPortfolio = (item: StoredPortfolio) => {
    if (item.id === storeRef.current.activeId) return
    // Keep current draft when switching away
    const cur = storeRef.current
    const withDraft = updateDraftPositions(
      cur,
      cur.activeId,
      labelsToPosMap(buysRef.current, divsRef.current),
    )
    const next = setActive(withDraft, item.id)
    commitStore(next)
    const fresh = next.items.find((i) => i.id === item.id)
    if (item.kind === 'classic') {
      if (!classicChart) return
      showPortfolio(classicChart, layoutFor(fresh) || FACTORY_POS)
    } else if (item.chart) {
      showPortfolio(item.chart, layoutFor(fresh))
    }
  }

  const onDownloadPortfolio = (item: StoredPortfolio) => {
    if (!item.csvText) {
      setStatusMsg('Re-upload this CSV once — then it can be downloaded from here.')
      return
    }
    const url = URL.createObjectURL(
      new Blob([item.csvText], { type: 'text/csv;charset=utf-8' }),
    )
    const a = document.createElement('a')
    a.href = url
    a.download = `${item.name.replace(/[\\/:*?"<>|]/g, '_')}.csv`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const onDeletePortfolio = (id: string) => {
    if (id === CLASSIC_ID) return
    const item = storeRef.current.items.find((i) => i.id === id)
    if (!item) return
    if (!confirm(`Delete “${item.name}”?`)) return
    const wasActive = storeRef.current.activeId === id
    const next = deletePortfolio(storeRef.current, id)
    commitStore(next)
    if (wasActive && classicChart) {
      const classicItem = next.items.find((i) => i.id === CLASSIC_ID)
      showPortfolio(classicChart, layoutFor(classicItem) || FACTORY_POS)
    }
  }

  const feesEur = store.items.find((i) => i.id === store.activeId)?.feesEur
  /** Break-even level once funding costs are counted; null = not drawn. */
  const feeLine = showFees && feesEur != null && feesEur > 0 ? feesEur : null

  const toggleFees = () => {
    const next = !showFees
    setShowFees(next)
    try {
      localStorage.setItem(FEES_KEY, next ? '1' : '0')
    } catch {
      /* ignore */
    }
  }

  const onFeesChange = (raw: string) => {
    const v = Number(raw)
    commitStore(
      updateFees(
        storeRef.current,
        storeRef.current.activeId,
        raw !== '' && Number.isFinite(v) && v >= 0 ? v : undefined,
      ),
    )
  }

  const scales = useMemo(() => {
    if (!data) return null
    const keys = seriesKeys(data)
    const xs = data.dates.map(parseDay)
    // Pad time axis from data span (auto: a few days before / after)
    const span = Math.max(xs[xs.length - 1] - xs[0], 7 * 86400000)
    const pad = Math.min(Math.max(span * 0.04, 2 * 86400000), 21 * 86400000)
    const fullMin = xs[0] - pad
    const fullMax = xs[xs.length - 1] + pad * 2.2
    const xMin = win?.start ?? fullMin
    const xMax = win?.end ?? fullMax
    const inWin = (t: number) => t >= xMin && t <= xMax
    const endYs = keys
      .filter((s) => data.series[s]?.length)
      .map((s) => data.series[s][data.series[s].length - 1])
    // Zoomed: fit the € axis to what is actually on screen.
    const allY = win
      ? [
          ...Object.values(data.series).flatMap((ser) =>
            ser.filter((_, i) => inWin(xs[i]!)),
          ),
          ...buys.filter((b) => inWin(b.lx)).map((b) => b.ly),
          ...divLabels.filter((d) => inWin(d.lx)).map((d) => d.ly),
          0,
          feeLine ?? 0,
        ]
      : [
          ...Object.values(data.series).flat(),
          ...buys.map((b) => b.ly),
          ...divLabels.map((d) => d.ly),
          ...endYs,
          0,
          feeLine ?? 0,
        ]
    const rawMin = Math.min(...allY)
    const rawMax = Math.max(...allY)
    const padY = Math.max((rawMax - rawMin) * 0.12, win ? 10 : 40)
    const yMin = rawMin - padY
    const yMax = rawMax + padY
    const xScale = (t: number) => M.left + ((t - xMin) / (xMax - xMin)) * PLOT_W
    const yScale = (v: number) => M.top + ((yMax - v) / (yMax - yMin)) * PLOT_H
    return {
      xs,
      xMin,
      xMax,
      fullMin,
      fullMax,
      yMin,
      yMax,
      xScale,
      yScale,
      keys,
    }
  }, [data, buys, divLabels, win, feeLine])

  const clientToSvg = useCallback((clientX: number, clientY: number) => {
    const svg = svgRef.current
    if (!svg) return { x: 0, y: 0 }
    const pt = svg.createSVGPoint()
    pt.x = clientX
    pt.y = clientY
    const ctm = svg.getScreenCTM()
    if (!ctm) return { x: 0, y: 0 }
    const p = pt.matrixTransform(ctm.inverse())
    return { x: p.x, y: p.y }
  }, [])

  const onPointerDown = (e: ReactPointerEvent, id: string) => {
    e.preventDefault()
    e.stopPropagation()
    ;(e.target as Element).setPointerCapture?.(e.pointerId)
    const item =
      buys.find((b) => b.id === id) ?? divLabels.find((d) => d.id === id)
    if (!item || !scales) return
    const p = clientToSvg(e.clientX, e.clientY)
    dragRef.current = {
      id,
      startX: p.x,
      startY: p.y,
      origLx: item.lx,
      origLy: item.ly,
    }
    setActiveLabel(id)
  }

  const MIN_SPAN = 7 * DAY_MS

  /** Set the zoom window, clamped to the data; full width resets to null. */
  const setWindow = (start: number, end: number) => {
    if (!scales) return
    const { fullMin, fullMax } = scales
    const full = fullMax - fullMin
    const span = Math.min(Math.max(end - start, MIN_SPAN), full)
    if (span >= full * 0.999) {
      setWin(null)
      return
    }
    const mid = (start + end) / 2
    let s0 = mid - span / 2
    s0 = Math.max(fullMin, Math.min(fullMax - span, s0))
    setWin({ start: s0, end: s0 + span })
  }

  const timeAtClient = (clientX: number) => {
    if (!scales) return 0
    const x = clientToSvg(clientX, 0).x
    return scales.xMin + ((x - M.left) / PLOT_W) * (scales.xMax - scales.xMin)
  }

  /** factor < 1 zooms in, keeping time `t` under the same screen spot. */
  const zoomAt = (factor: number, t?: number) => {
    if (!scales) return
    const { xMin, xMax } = scales
    const at = t ?? (xMin + xMax) / 2
    let ns = at - (at - xMin) * factor
    let ne = at + (xMax - at) * factor
    const span = Math.max(ne - ns, MIN_SPAN)
    if (span !== ne - ns) {
      const k = (at - xMin) / (xMax - xMin)
      ns = at - span * k
      ne = ns + span
    }
    if (!scales) return
    const full = scales.fullMax - scales.fullMin
    if (ne - ns >= full * 0.999) {
      setWin(null)
      return
    }
    ns = Math.max(scales.fullMin, Math.min(scales.fullMax - (ne - ns), ns))
    setWin({ start: ns, end: ns + (ne - ns) })
  }

  const panBy = (dt: number) => {
    if (!scales || !win) return
    setWindow(scales.xMin + dt, scales.xMax + dt)
  }

  const onPlotPointerDown = (e: ReactPointerEvent) => {
    ;(e.target as Element).setPointerCapture?.(e.pointerId)
    pointersRef.current.set(e.pointerId, e.clientX)
    if (!scales) return
    const pts = [...pointersRef.current.values()]
    if (pts.length >= 2) {
      const [a, b] = pts as [number, number]
      panRef.current = {
        kind: 'pinch',
        d0: Math.max(Math.abs(a - b), 1),
        mid: timeAtClient((a + b) / 2),
        start: scales.xMin,
        end: scales.xMax,
      }
    } else {
      panRef.current = {
        kind: 'pan',
        x0: e.clientX,
        start: scales.xMin,
        end: scales.xMax,
      }
    }
  }

  const onWheel = (e: WheelEvent) => {
    if (!scales) return
    if (e.ctrlKey || e.metaKey) {
      // Ctrl/⌘ + scroll, or trackpad pinch: zoom around the pointer.
      e.preventDefault()
      const f = Math.min(2, Math.max(0.5, Math.exp(e.deltaY * 0.01)))
      zoomAt(f, timeAtClient(e.clientX))
      return
    }
    const dx = e.shiftKey ? e.deltaY : e.deltaX
    if (win && Math.abs(dx) > Math.abs(e.shiftKey ? 0 : e.deltaY)) {
      // Sideways swipe / Shift + scroll pans the plot, axes stay put.
      e.preventDefault()
      const rect = svgRef.current?.getBoundingClientRect()
      const unit = rect ? (rect.width / svgRef.current!.viewBox.baseVal.width) : 1
      panBy(((dx / unit) / PLOT_W) * (scales.xMax - scales.xMin))
    }
  }

  useEffect(() => {
    wheelRef.current = onWheel
  })

  const hasChart = data != null
  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    const h = (e: WheelEvent) => wheelRef.current?.(e)
    svg.addEventListener('wheel', h, { passive: false })
    return () => svg.removeEventListener('wheel', h)
  }, [hasChart])

  const onPointerMove = (e: ReactPointerEvent) => {
    const pan = panRef.current
    if (pan && pointersRef.current.has(e.pointerId) && scales) {
      pointersRef.current.set(e.pointerId, e.clientX)
      if (pan.kind === 'pinch') {
        const pts = [...pointersRef.current.values()]
        if (pts.length < 2) return
        const d = Math.max(Math.abs(pts[0]! - pts[1]!), 1)
        const f = pan.d0 / d
        setWindow(
          pan.mid - (pan.mid - pan.start) * f,
          pan.mid + (pan.end - pan.mid) * f,
        )
      } else if (win) {
        const dxSvg =
          clientToSvg(e.clientX, 0).x - clientToSvg(pan.x0, 0).x
        const dt = -(dxSvg / PLOT_W) * (pan.end - pan.start)
        setWindow(pan.start + dt, pan.end + dt)
      }
      return
    }
    const drag = dragRef.current
    if (!drag || !scales) return
    const p = clientToSvg(e.clientX, e.clientY)
    const dxPx = p.x - drag.startX
    const dyPx = p.y - drag.startY
    const newLx = drag.origLx + (dxPx / PLOT_W) * (scales.xMax - scales.xMin)
    const newLy = drag.origLy - (dyPx / PLOT_H) * (scales.yMax - scales.yMin)
    const patch = (prev: Buy[]) =>
      prev.map((b) => (b.id === drag.id ? { ...b, lx: newLx, ly: newLy } : b))
    setBuys(patch)
    setDivLabels(patch)
  }

  const flashSaved = useCallback(() => {
    setSaveFlash(true)
    if (saveFlashTimer.current) clearTimeout(saveFlashTimer.current)
    saveFlashTimer.current = setTimeout(() => setSaveFlash(false), 1600)
  }, [])

  const saveLayout = useCallback(
    async (reason: string) => {
      const map = labelsToPosMap(buysRef.current, divsRef.current)
      if (!Object.keys(map).length) return
      const gen = ++saveGen.current
      const id = storeRef.current.activeId
      const next =
        reason === 'manual'
          ? updateSavedPositions(storeRef.current, id, map)
          : updateDraftPositions(storeRef.current, id, map)
      commitStore(next)

      if (
        reason === 'manual' &&
        import.meta.env.DEV &&
        id === CLASSIC_ID
      ) {
        try {
          await fetch('/api/save-positions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ buys: map }),
          })
        } catch {
          /* ignore */
        }
      }
      if (gen !== saveGen.current) return
      if (reason === 'manual') flashSaved()
    },
    [commitStore, flashSaved],
  )

  const onPointerUp = (e?: ReactPointerEvent) => {
    if (e) pointersRef.current.delete(e.pointerId)
    if (!pointersRef.current.size) panRef.current = null
    const wasDragging = !!dragRef.current
    dragRef.current = null
    setActiveLabel(null)
    if (wasDragging) void saveLayout('drag')
  }

  const reset = () => {
    if (!data) return
    saveGen.current += 1
    dragRef.current = null
    const item = storeRef.current.items.find(
      (i) => i.id === storeRef.current.activeId,
    )
    const saved = item?.positions
    const fallback =
      item?.kind === 'classic' || storeRef.current.activeId === CLASSIC_ID
        ? FACTORY_POS
        : null
    const restore =
      saved && Object.keys(saved).length ? saved : fallback
    const buyIds = new Set(data.buys.map((b) => b.id))
    const laid = applyPositions([...data.buys, ...(data.divs ?? [])], restore)
    const nextBuys = laid.filter((b) => buyIds.has(b.id))
    const nextDivs = laid.filter((b) => !buyIds.has(b.id))
    buysRef.current = nextBuys
    divsRef.current = nextDivs
    setBuys(nextBuys)
    setDivLabels(nextDivs)
    // Sync draft back to the Save snapshot (do not overwrite Save)
    commitStore(
      updateDraftPositions(
        storeRef.current,
        storeRef.current.activeId,
        labelsToPosMap(nextBuys, nextDivs),
      ),
    )
  }

  const exportPng = async () => {
    const svg = svgRef.current
    if (!svg) return

    // Full drawing width (the SVG grows to fit the right-side end labels).
    const fullW = svg.viewBox.baseVal?.width || W
    const clone = svg.cloneNode(true) as SVGSVGElement
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
    clone.setAttribute('width', String(fullW))
    clone.setAttribute('height', String(H))
    clone.setAttribute('viewBox', `0 0 ${fullW} ${H}`)
    clone.setAttribute(
      'style',
      `font-family: "IBM Plex Sans", "Segoe UI", Arial, sans-serif; background:${chartUi.bg};`,
    )

    const xml = new XMLSerializer().serializeToString(clone)
    const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml)

    const img = new Image()
    img.decoding = 'sync'
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve()
      img.onerror = () => reject(new Error('svg image load failed'))
      img.src = url
    })

    const canvas = document.createElement('canvas')
    canvas.width = fullW * EXPORT_SCALE
    canvas.height = H * EXPORT_SCALE
    const ctx = canvas.getContext('2d')!
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.fillStyle = chartUi.bg
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)

    const a = document.createElement('a')
    a.href = canvas.toDataURL('image/png')
    a.download = 'investcalculator_chart.png'
    a.click()
  }

  if (!data || !scales) {
    return (
      <div className="app">
        <div className="toolbar">
          <h1>Invest Calculator</h1>
          <p>Loading chart data…</p>
        </div>
      </div>
    )
  }

  const { xScale, yScale, yMin, yMax, keys: seriesOrder } = scales
  const zeroY = yScale(0)
  const endX = M.left + PLOT_W + 8
  const nameOf = (sym: string) =>
    data.labels?.[sym] ?? DEFAULT_LABELS[sym] ?? sym
  const lastIdx = data.dates.length - 1
  const ci = cursor == null ? lastIdx : Math.max(0, Math.min(cursor, lastIdx))
  const rewound = ci < lastIdx
  /** Start of a “last N months” range, ending at the latest data day. */
  const rangeStart = (months: number | null) => {
    if (months == null) return -Infinity
    const d = new Date(parseDay(data.dates[lastIdx]!))
    d.setMonth(d.getMonth() - months)
    return d.getTime()
  }
  const cursorDate = data.dates[ci]!
  /** Everything below the chart reflects the chart as of the cursor day. */
  const view = rewound ? truncateChart(data, ci) : data
  const invested = investedBySeries(view)
  const delta =
    data.deltaAllVoo ??
    (data.series.ALL_VOO
      ? data.series.ALL_VOO[data.series.ALL_VOO.length - 1]! -
        data.series.TOTAL[data.series.TOTAL.length - 1]!
      : 0)

  const paths = seriesOrder
    .filter((sym) => visible[sym] !== false && data.series[sym])
    .map((sym) => {
      const pts = data.dates
        .map(
          (d, i) =>
            `${xScale(parseDay(d)).toFixed(1)},${yScale(data.series[sym][i]).toFixed(1)}`,
        )
        .join(' ')
      const live = data.dates
        .slice(0, ci + 1)
        .map(
          (d, i) =>
            `${xScale(parseDay(d)).toFixed(1)},${yScale(data.series[sym][i]).toFixed(1)}`,
        )
        .join(' ')
      const future = data.dates
        .slice(ci)
        .map(
          (d, i) =>
            `${xScale(parseDay(d)).toFixed(1)},${yScale(data.series[sym][ci + i]).toFixed(1)}`,
        )
        .join(' ')
      return { sym, pts, live, future }
    })

  // Legend (“памятка”): text rows, then the plot corner it overlaps least.
  const legendRows = seriesOrder
    .filter((sym) => visible[sym] !== false && view.series[sym])
    .map((sym) => {
      const put = invested[sym] ?? 0
      const earn = view.series[sym]?.[view.series[sym].length - 1] ?? 0
      const now = put + earn
      const div =
        sym === 'ALL_VOO' ? 0 : (view.dividendsEur?.[sym] ?? 0)
      const divText =
        div >= 0.5
          ? ` · div ${fmtEur(div)}`
          : div <= -0.5
            ? ` · div ${fmtEur(div)}`
            : ''
      const cash = sym === 'TOTAL' ? (view.cashEur ?? 0) : 0
      const cashText = cash >= 0.5 ? ` · + idle cash ${fmtEur(cash)}` : ''
      const putText = incognito
        ? ''
        : put > 0
          ? ` · in ${fmtEur(put)} → ${fmtEur(now)}${divText}${cashText}`
          : divText
      return { sym, putText }
    })
  const legendPos = (() => {
    const longest = legendRows.reduce(
      (m, r) => Math.max(m, (nameOf(r.sym) + r.putText).length),
      0,
    )
    const w = Math.min(PLOT_W - 16, longest * 6.7 + 40)
    const h = legendRows.length * 18 + 8
    const pad = 6
    const diffShown =
      visible.TOTAL !== false &&
      visible.ALL_VOO !== false &&
      Boolean(data.series.ALL_VOO) &&
      !incognito &&
      Math.abs(delta) >= 1
    const left = M.left + pad
    const right = M.left + PLOT_W - w - pad
    const top = M.top + pad
    const bottom = M.top + PLOT_H - h - pad
    // Preference order breaks ties: top-left first (the classic spot).
    const corners = [
      { x: left, y: top },
      { x: left, y: bottom },
      { x: right, y: diffShown ? top + 36 : top },
      { x: right, y: bottom },
    ]
    const hits = (c: { x: number; y: number }) => {
      const m = 4
      const inBox = (x: number, y: number) =>
        x >= c.x - m && x <= c.x + w + m && y >= c.y - m && y <= c.y + h + m
      let score = 0
      for (const sym of seriesOrder) {
        if (visible[sym] === false || !data.series[sym]) continue
        const ys = data.series[sym]
        data.dates.forEach((d, i) => {
          if (inBox(xScale(parseDay(d)), yScale(ys[i]!))) score += 1
        })
      }
      // Buy / dividend labels count heavily — covering them is worse.
      if (showLabels && !incognito) {
        for (const b of [...buys, ...divLabels]) {
          if (visible[b.sym] === false) continue
          if (inBox(xScale(b.lx), yScale(b.ly))) score += 25
        }
      }
      if (diffShown) {
        const bx = M.left + PLOT_W - 168
        const by = M.top + 8
        if (c.x < bx + 156 && c.x + w > bx && c.y < by + 28 && c.y + h > by)
          score += 1000
      }
      return score
    }
    let best = corners[0]!
    let bestScore = Infinity
    for (const c of corners) {
      const sc = hits(c)
      if (sc < bestScore) {
        best = c
        bestScore = sc
      }
    }
    return { ...best, w, h }
  })()

  // Right-side end labels; the SVG widens so they are never clipped and the
  // stage scrolls horizontally instead.
  const endLabels = seriesOrder
    .filter((sym) => visible[sym] !== false && data.series[sym])
    .map((sym) => {
      const val = view.series[sym][view.series[sym].length - 1]!
      const pct = fmtPct(val, invested[sym] ?? 0)
      const text = incognito
        ? nameOf(sym)
        : pct
          ? `${nameOf(sym)} ${fmtEnd(val)} (${pct})`
          : `${nameOf(sym)} ${fmtEnd(val)}`
      return { sym, val, text }
    })
  const feeText =
    feeLine == null ? '' : incognito ? 'Fees' : `Fees ${fmtEur(feeLine)}`
  const endW = [...endLabels.map((l) => l.text), feeText].reduce(
    (m, t) => Math.max(m, t.length * 7.6),
    0,
  )
  const svgW = Math.max(W, Math.ceil(endX + endW + 16))

  // Time ticks for the visible window: months, weeks or days.
  const months: { t: number; label: string }[] = []
  {
    const spanDays = (scales.xMax - scales.xMin) / DAY_MS
    const start = new Date(scales.xMin)
    const end = new Date(scales.xMax)
    if (spanDays > 120) {
      const step = Math.max(1, Math.ceil(spanDays / 30 / 12))
      const cur = new Date(start.getFullYear(), start.getMonth() + 1, 1)
      while (cur <= end) {
        months.push({
          t: cur.getTime(),
          label: cur.toLocaleString('en-US', { month: 'short', year: 'numeric' }),
        })
        cur.setMonth(cur.getMonth() + step)
      }
    } else {
      const stepDays = spanDays > 45 ? 7 : spanDays > 16 ? 3 : 1
      const cur = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1)
      if (stepDays === 7) cur.setDate(cur.getDate() + ((8 - cur.getDay()) % 7))
      while (cur <= end) {
        months.push({
          t: cur.getTime(),
          label: cur.toLocaleString('en-US', { month: 'short', day: 'numeric' }),
        })
        cur.setDate(cur.getDate() + stepDays)
      }
    }
  }

  const yTicks = []
  {
    const span = yMax - yMin
    const step =
      span > 2000
        ? 500
        : span > 800
          ? 200
          : span > 300
            ? 100
            : span > 120
              ? 50
              : span > 50
                ? 25
                : 10
    for (let v = Math.ceil(yMin / step) * step; v <= yMax; v += step) yTicks.push(v)
  }

  return (
    <div className="app">
      <aside className="sidebar" aria-label="Saved statements">
        <div className="sidebar-head">
          <h2>Portfolios</h2>
          <button
            type="button"
            className="sidebar-upload"
            disabled={busy}
            onClick={() => fileRef.current?.click()}
          >
            {busy ? '…' : '+ CSV'}
          </button>
        </div>
        <ul className="portfolio-list">
          {store.items.map((item) => {
            const selected = item.id === store.activeId
            return (
              <li key={item.id} className={selected ? 'selected' : ''}>
                <button
                  type="button"
                  className="portfolio-item"
                  onClick={() => selectPortfolio(item)}
                >
                  <span className="portfolio-name">{item.name}</span>
                  <span className="portfolio-meta">
                    {item.buysCount} buys
                    {item.asOf ? ` · ${item.asOf}` : ''}
                  </span>
                </button>
                {item.kind === 'upload' ? (
                  <div className="portfolio-actions">
                    <button
                      type="button"
                      className="portfolio-download"
                      title={`Download ${item.name}`}
                      aria-label={`Download ${item.name}`}
                      onClick={() => onDownloadPortfolio(item)}
                    >
                      <svg
                        width="16"
                        height="16"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden
                      >
                        <path d="M12 4v11" />
                        <path d="M7 10l5 5 5-5" />
                        <path d="M5 20h14" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      className="portfolio-delete"
                      title={`Delete ${item.name}`}
                      aria-label={`Delete ${item.name}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        onDeletePortfolio(item.id)
                      }}
                    >
                      <svg
                        width="16"
                        height="16"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden
                      >
                        <path d="M3 6h18" />
                        <path d="M8 6V4h8v2" />
                        <path d="M19 6l-1 14H6L5 6" />
                        <path d="M10 11v6M14 11v6" />
                      </svg>
                    </button>
                  </div>
                ) : (
                  <span className="portfolio-badge" title="Built-in demo">
                    demo
                  </span>
                )}
              </li>
            )
          })}
        </ul>
      </aside>

      <div className="main">
        <div className="toolbar">
          <h1>Invest Calculator</h1>
          <button type="button" onClick={reset}>
            Reset layout
          </button>
          <button
            type="button"
            className={saveFlash ? 'saved' : undefined}
            onClick={() => void saveLayout('manual')}
          >
            {saveFlash ? 'Saved' : 'Save layout'}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => fileRef.current?.click()}
          >
            {busy ? 'Loading…' : 'Upload CSV'}
          </button>
          <button
            type="button"
            disabled={busy}
            title="Rebuild chart with latest prices through today"
            onClick={() => void refreshToToday()}
          >
            {busy ? 'Updating…' : 'Refresh to today'}
          </button>
          <button type="button" className="primary" onClick={exportPng}>
            Export PNG
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".csv,text/csv"
            hidden
            onChange={(e) => void onUpload(e.target.files?.[0] ?? null)}
          />
          {statusMsg.startsWith('Upload failed') ||
          statusMsg.startsWith('Failed to load') ||
          statusMsg.startsWith('Refresh failed') ||
          statusMsg.startsWith('Re-upload') ? (
            <p className="error-msg">{statusMsg}</p>
          ) : null}
        </div>

        <div className="toggles" role="group" aria-label="Series visibility">
          {seriesOrder.map((sym) => (
            <button
              key={sym}
              type="button"
              className={`toggle${visible[sym] !== false ? ' on' : ''}`}
              style={
                {
                  '--c': seriesColor(sym),
                } as CSSProperties
              }
              onClick={() => toggleSeries(sym)}
              aria-pressed={visible[sym] !== false}
            >
              <span className="swatch" />
              {nameOf(sym)}
            </button>
          ))}
          <button
            type="button"
            className={`toggle${showFees ? ' on' : ''}`}
            style={{ '--c': chartUi.fees } as CSSProperties}
            title="Break-even line: TOTAL has to rise above it to cover funding fees"
            onClick={toggleFees}
            aria-pressed={showFees}
          >
            <span className="swatch dashed" />
            Fees
          </button>
          {showFees && !incognito && (
            <label className="fees-input">
              €
              <input
                type="number"
                inputMode="decimal"
                min={0}
                step="any"
                placeholder="amount"
                aria-label="Total fees in EUR"
                value={feesEur ?? ''}
                onChange={(e) => onFeesChange(e.target.value)}
              />
            </label>
          )}
          <div className="switch-group">
            <label className="switch" title="Buy labels on the chart">
              <input
                type="checkbox"
                checked={showLabels}
                onChange={(e) => setShowLabels(e.target.checked)}
              />
              <span className="switch-track" aria-hidden />
              <span className="switch-text">Buy labels</span>
            </label>
            <label
              className="switch"
              title="Hide all amounts and axis numbers — curves only"
            >
              <input
                type="checkbox"
                checked={incognito}
                onChange={(e) => setIncognito(e.target.checked)}
              />
              <span className="switch-track" aria-hidden />
              <span className="switch-text">Incognito</span>
            </label>
            <label className="switch" title="Switch light / dark theme">
              <input
                type="checkbox"
                checked={theme === 'dark'}
                onChange={(e) =>
                  setTheme(e.target.checked ? 'dark' : 'light')
                }
              />
              <span className="switch-track" aria-hidden />
              <span className="switch-text">
                {theme === 'dark' ? 'Dark' : 'Light'}
              </span>
            </label>
          </div>
        </div>

        <div className="stage">
          <svg
            ref={svgRef}
            width={svgW}
            height={H}
            viewBox={`0 0 ${svgW} ${H}`}
            style={{
              fontFamily: '"IBM Plex Sans", "Segoe UI", Arial, sans-serif',
              // Whole chart fits the stage; zoom / pan happen inside the plot.
              width: '100%',
            }}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerLeave={onPointerUp}
          >
            <rect x={0} y={0} width={svgW} height={H} fill={chartUi.bg} />
            <defs>
              {/* Time-dependent content is clipped to the plot's x-range, so
                  zooming / panning never draws over the € axis. */}
              <clipPath id="plot-clip">
                <rect x={M.left} y={0} width={PLOT_W} height={H} />
              </clipPath>
            </defs>
            <text
              x={W / 2}
              y={26}
              textAnchor="middle"
              fontSize={15}
              fontWeight={650}
              fill={chartUi.fg}
            >
              Earnings
            </text>

            {yTicks.map((v) => (
              <g key={v}>
                <line
                  x1={M.left}
                  x2={M.left + PLOT_W}
                  y1={yScale(v)}
                  y2={yScale(v)}
                  stroke={chartUi.grid}
                  strokeWidth={0.8}
                />
                {!incognito && (
                  <text
                    x={M.left - 8}
                    y={yScale(v) + 4}
                    textAnchor="end"
                    fontSize={11}
                    fill={chartUi.muted}
                  >
                    {v}
                  </text>
                )}
              </g>
            ))}
            <g clipPath="url(#plot-clip)">
            {months.map((m) => (
              <g key={m.t}>
                <line
                  x1={xScale(m.t)}
                  x2={xScale(m.t)}
                  y1={M.top}
                  y2={M.top + PLOT_H}
                  stroke={chartUi.grid}
                  strokeWidth={0.6}
                />
                {!incognito && (
                  <text
                    x={xScale(m.t)}
                    y={H - 16}
                    textAnchor="middle"
                    fontSize={11}
                    fill={chartUi.muted}
                  >
                    {m.label}
                  </text>
                )}
              </g>
            ))}
            </g>

            <line
              x1={M.left}
              x2={M.left + PLOT_W}
              y1={zeroY}
              y2={zeroY}
              stroke={chartUi.zero}
              strokeWidth={1}
              strokeDasharray="4 3"
            />
            {feeLine != null && (
              <line
                x1={M.left}
                x2={M.left + PLOT_W}
                y1={yScale(feeLine)}
                y2={yScale(feeLine)}
                stroke={chartUi.fees}
                strokeWidth={1.8}
                strokeDasharray="7 4"
              />
            )}

            <g clipPath="url(#plot-clip)">
            {/* Drag to pan when zoomed, pinch / Ctrl+scroll / double-click to zoom. */}
            <rect
              x={M.left}
              y={M.top}
              width={PLOT_W}
              height={PLOT_H}
              fill="transparent"
              style={{ cursor: win ? 'grab' : 'zoom-in', touchAction: 'pan-y' }}
              onPointerDown={onPlotPointerDown}
              onDoubleClick={(e) => zoomAt(0.5, timeAtClient(e.clientX))}
            />

            {rewound &&
              paths.map(({ sym, future }) => (
                <polyline
                  key={`future-${sym}`}
                  fill="none"
                  points={future}
                  stroke={seriesColor(sym)}
                  strokeWidth={1.4}
                  strokeDasharray="4 4"
                  opacity={0.45}
                  style={{ pointerEvents: 'none' }}
                />
              ))}

            {paths.map(({ sym, pts, live }) => (
              <polyline
                key={sym}
                fill="none"
                points={rewound ? live : pts}
                stroke={seriesColor(sym)}
                strokeWidth={
                  sym === 'TOTAL' || sym === 'ALL_VOO' ? 2.4 : 1.8
                }
                strokeDasharray={sym === 'ALL_VOO' ? '7 4' : undefined}
                style={{ pointerEvents: 'none' }}
              />
            ))}
            </g>

            {legendRows.length > 0 && (
              <rect
                x={legendPos.x}
                y={legendPos.y}
                width={legendPos.w}
                height={legendPos.h}
                rx={6}
                fill={chartUi.chip}
                fillOpacity={0.82}
              />
            )}
            {legendRows.map(({ sym, putText }, i) => {
                return (
                  <g
                    key={sym}
                    transform={`translate(${legendPos.x + 8}, ${legendPos.y + 14 + i * 18})`}
                  >
                    <line
                      x1={0}
                      x2={18}
                      y1={0}
                      y2={0}
                      stroke={seriesColor(sym)}
                      strokeWidth={
                        sym === 'TOTAL' || sym === 'ALL_VOO' ? 2.4 : 1.8
                      }
                      strokeDasharray={
                        sym === 'ALL_VOO' ? '7 4' : undefined
                      }
                    />
                    <text x={24} y={4} fontSize={12} fill={chartUi.fg}>
                      {nameOf(sym)}
                      {putText ? (
                        <tspan fill={chartUi.muted} fontWeight={500}>
                          {putText}
                        </tspan>
                      ) : null}
                    </text>
                  </g>
                )
              })}

            {!incognito && (
              <text
                x={18}
                y={M.top + PLOT_H / 2}
                transform={`rotate(-90 18 ${M.top + PLOT_H / 2})`}
                textAnchor="middle"
                fontSize={12}
                fill={chartUi.muted}
              >
                €
              </text>
            )}

            <g clipPath="url(#plot-clip)">
            {buys.filter((b) => visible[b.sym] !== false && b.date <= cursorDate).map((b) => {
              const sym = b.sym
              // Series points are end-of-day closes; a buy happens during the
              // day, so mark it at the start of that day (= previous close).
              const bi = data.dates.indexOf(b.date)
              const atStart = bi > 0 && data.series[sym]?.[bi - 1] != null
              const px = xScale(
                parseDay(atStart ? data.dates[bi - 1]! : b.date),
              )
              const py = yScale(atStart ? data.series[sym]![bi - 1]! : b.y)
              const lx = xScale(b.lx)
              const ly = yScale(b.ly)
              const color = seriesColor(sym)
              const padX = 6
              const tw = b.label.length * 6.4 + padX * 2
              const th = 18
              const dist = Math.hypot(lx - px, ly - py)
              const labelsOn = showLabels && !incognito
              return (
                <g key={b.id}>
                  {labelsOn && dist > 10 && (
                    <line
                      x1={px}
                      y1={py}
                      x2={lx}
                      y2={ly}
                      stroke={color}
                      strokeWidth={0.9}
                    />
                  )}
                  <circle
                    cx={px}
                    cy={py}
                    r={4.5}
                    fill={color}
                    stroke={chartUi.markerStroke}
                    strokeWidth={1}
                  />
                  {labelsOn && (
                    <g
                      className="label-hit"
                      transform={`translate(${lx - tw / 2}, ${ly - th / 2})`}
                      onPointerDown={(e) => onPointerDown(e, b.id)}
                    >
                      {/* Larger invisible hit target for fingers */}
                      <rect
                        x={-10}
                        y={-10}
                        width={tw + 20}
                        height={th + 20}
                        fill="transparent"
                      />
                      <rect
                        width={tw}
                        height={th}
                        rx={4}
                        fill={chartUi.chip}
                        stroke={color}
                        strokeWidth={active === b.id ? 1.6 : 0.9}
                        opacity={0.96}
                      />
                      <text
                        x={tw / 2}
                        y={th / 2 + 4}
                        textAnchor="middle"
                        fontSize={11}
                        fontWeight={700}
                        fill={color}
                        style={{ pointerEvents: 'none' }}
                      >
                        {b.label}
                      </text>
                    </g>
                  )}
                </g>
              )
            })}

            {divLabels
              .filter((d) => visible[d.sym] !== false && d.date <= cursorDate)
              .map((d) => {
                const color = seriesColor(d.sym)
                const cx = xScale(parseDay(d.date))
                const cy = yScale(d.y)
                const lx = xScale(d.lx)
                const ly = yScale(d.ly)
                const s = 5
                const padX = 5
                const tw = d.label.length * 6.2 + padX * 2
                const th = 16
                const dist = Math.hypot(lx - cx, ly - cy)
                const labelsOn = showLabels && !incognito
                return (
                  <g key={d.id}>
                    {!incognito && <title>{d.label}</title>}
                    {labelsOn && dist > 10 && (
                      <line
                        x1={cx}
                        y1={cy}
                        x2={lx}
                        y2={ly}
                        stroke={color}
                        strokeWidth={0.8}
                        strokeDasharray="2 2"
                      />
                    )}
                    <polygon
                      points={`${cx},${cy - s} ${cx + s},${cy} ${cx},${cy + s} ${cx - s},${cy}`}
                      fill={chartUi.chip}
                      stroke={color}
                      strokeWidth={1.4}
                    />
                    {labelsOn && (
                      <g
                        className="label-hit"
                        transform={`translate(${lx - tw / 2}, ${ly - th / 2})`}
                        onPointerDown={(e) => onPointerDown(e, d.id)}
                      >
                        <rect
                          x={-10}
                          y={-10}
                          width={tw + 20}
                          height={th + 20}
                          fill="transparent"
                        />
                        <rect
                          width={tw}
                          height={th}
                          rx={3}
                          fill={chartUi.chip}
                          stroke={color}
                          strokeWidth={active === d.id ? 1.6 : 0.9}
                          strokeDasharray="3 2"
                          opacity={0.96}
                        />
                        <text
                          x={tw / 2}
                          y={th / 2 + 3.5}
                          textAnchor="middle"
                          fontSize={10}
                          fontWeight={700}
                          fill={color}
                          style={{ pointerEvents: 'none' }}
                        >
                          {d.label}
                        </text>
                      </g>
                    )}
                  </g>
                )
              })}

            {(() => {
              const cx = xScale(parseDay(cursorDate))
              if (cx < M.left - 1 || cx > M.left + PLOT_W + 1) return null
              const label = cursorDate
              const tw = label.length * 6.6 + 16
              const tx = Math.max(
                M.left + tw / 2,
                Math.min(M.left + PLOT_W - tw / 2, cx),
              )
              return (
                <g style={{ pointerEvents: 'none' }}>
                  <line
                    x1={cx}
                    x2={cx}
                    y1={M.top}
                    y2={M.top + PLOT_H}
                    stroke={chartUi.fg}
                    strokeWidth={1.2}
                    strokeDasharray={rewound ? undefined : '3 3'}
                    opacity={rewound ? 0.85 : 0.35}
                  />
                  {seriesOrder
                    .filter((sym) => visible[sym] !== false && data.series[sym])
                    .map((sym) => (
                      <circle
                        key={`cur-${sym}`}
                        cx={cx}
                        cy={yScale(data.series[sym][ci]!)}
                        r={4}
                        fill={seriesColor(sym)}
                        stroke={chartUi.markerStroke}
                        strokeWidth={1.2}
                      />
                    ))}
                  <g transform={`translate(${tx - tw / 2}, ${M.top - 20})`}>
                    <rect
                      width={tw}
                      height={18}
                      rx={9}
                      fill={chartUi.chip}
                      stroke={chartUi.fg}
                      strokeWidth={rewound ? 1.2 : 0.6}
                    />
                    <text
                      x={tw / 2}
                      y={13}
                      textAnchor="middle"
                      fontSize={11}
                      fontWeight={700}
                      fill={chartUi.fg}
                    >
                      {label}
                    </text>
                  </g>
                </g>
              )
            })()}
            </g>

            {(!win || xScale(parseDay(data.dates[lastIdx]!)) <= M.left + PLOT_W) &&
              endLabels.map(({ sym, val, text }) => {
                const color = seriesColor(sym)
                return (
                  <text
                    key={`end-${sym}`}
                    x={endX}
                    y={Math.max(M.top + 8, Math.min(M.top + PLOT_H, yScale(val))) + 4}
                    fontSize={12}
                    fontWeight={700}
                    fill={color}
                    textAnchor="start"
                  >
                    {text}
                  </text>
                )
              })}

            {feeLine != null && (
              <text
                x={endX}
                y={yScale(feeLine) + 4}
                fontSize={12}
                fontWeight={700}
                fill={chartUi.fees}
              >
                {feeText}
              </text>
            )}

            {visible.TOTAL !== false &&
              visible.ALL_VOO !== false &&
              data.series.ALL_VOO &&
              !incognito &&
              Math.abs(delta) >= 1 && (
                <g>
                  <rect
                    x={M.left + PLOT_W - 168}
                    y={M.top + 8}
                    width={156}
                    height={28}
                    rx={6}
                    fill={chartUi.chip}
                    stroke={seriesColor('ALL_VOO')}
                    strokeWidth={1.2}
                  />
                  <text
                    x={M.left + PLOT_W - 90}
                    y={M.top + 27}
                    textAnchor="middle"
                    fontSize={12}
                    fontWeight={700}
                    fill={seriesColor('ALL_VOO')}
                  >
                    {`diff vs TOTAL: ${fmtEnd(delta)}`}
                  </text>
                </g>
              )}

          </svg>
        </div>

        <div className="zoombar">
          <div
            className="panbar"
            hidden={!win}
            onPointerDown={(e) => {
              // Click on the track: jump the window there.
              if (!scales || e.target !== e.currentTarget) return
              const r = e.currentTarget.getBoundingClientRect()
              const t =
                scales.fullMin +
                ((e.clientX - r.left) / r.width) * (scales.fullMax - scales.fullMin)
              const half = (scales.xMax - scales.xMin) / 2
              setWindow(t - half, t + half)
            }}
          >
            {win && (
              <div
                className="panbar-thumb"
                style={{
                  left: `${((scales.xMin - scales.fullMin) / (scales.fullMax - scales.fullMin)) * 100}%`,
                  width: `${((scales.xMax - scales.xMin) / (scales.fullMax - scales.fullMin)) * 100}%`,
                }}
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId)
                  const track = e.currentTarget.parentElement!.getBoundingClientRect()
                  const x0 = e.clientX
                  const s0 = scales.xMin
                  const e0 = scales.xMax
                  const full = scales.fullMax - scales.fullMin
                  const move = (ev: PointerEvent) => {
                    const dt = ((ev.clientX - x0) / track.width) * full
                    setWindow(s0 + dt, e0 + dt)
                  }
                  const el = e.currentTarget
                  const up = () => {
                    el.removeEventListener('pointermove', move)
                    el.removeEventListener('pointerup', up)
                    el.removeEventListener('pointercancel', up)
                  }
                  el.addEventListener('pointermove', move)
                  el.addEventListener('pointerup', up)
                  el.addEventListener('pointercancel', up)
                }}
              />
            )}
          </div>
          <div className="range-buttons" role="group" aria-label="Time range">
            {RANGES.map((r) => {
              const start = rangeStart(r.months)
              // Small right margin so the latest point isn't glued to the edge.
              const lastT = parseDay(data.dates[lastIdx]!)
              const end = Math.min(scales.fullMax, lastT + (lastT - start) * 0.05)
              const active =
                r.months == null
                  ? !win
                  : start > scales.fullMin &&
                    !!win &&
                    Math.abs(win.start - start) < DAY_MS &&
                    Math.abs(win.end - end) < DAY_MS
              return (
                <button
                  key={r.label}
                  type="button"
                  className={active ? 'on' : undefined}
                  aria-pressed={active}
                  onClick={() => {
                    if (r.months == null || start <= scales.fullMin) setWin(null)
                    else setWin({ start, end })
                  }}
                >
                  {r.label}
                </button>
              )
            })}
          </div>
          <div className="zoom-buttons" role="group" aria-label="Zoom">
            <button type="button" title="Zoom out" onClick={() => zoomAt(1.6)} disabled={!win}>
              −
            </button>
            <button type="button" title="Zoom in" onClick={() => zoomAt(0.6)}>
              +
            </button>
            <button type="button" title="Show everything" onClick={() => setWin(null)} disabled={!win}>
              Fit
            </button>
          </div>
        </div>

        <div className="scrubber">
          <input
            type="range"
            min={0}
            max={lastIdx}
            step={1}
            value={ci}
            aria-label="Rewind time"
            onChange={(e) => setCursor(Number(e.target.value))}
          />
          <span className="scrubber-date">
            {rewound ? `As of ${cursorDate}` : `Today · ${cursorDate}`}
          </span>
          <button
            type="button"
            disabled={!rewound}
            onClick={() => setCursor(null)}
          >
            Now
          </button>
        </div>

        <Analytics
          data={view}
          invested={invested}
          incognito={incognito}
          nameOf={nameOf}
          color={seriesColor}
        />

        <a className="more-projects" href="https://denyspiven.github.io/Side-Projects/">
          More projects
        </a>
      </div>
    </div>
  )
}
