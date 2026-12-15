import React, { createContext, useContext, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { analyze } from '../lib/aiEngine.js';
import { vwapFromTicks } from '../lib/indicators.js';
import { applyStrategy, marketRegime, horizonFit, buyTurnSignal, holdingStrategy, uptrendState } from '../lib/strategy.js';
import { detectCorporateAction, tapeWarning } from '../lib/corporateAction.js';
import { analyzeTape } from '../lib/tape.js';
import { classifyTier } from '../lib/tiers.js';
import { coachProfile } from '../lib/autoCoach.js';
import { entryFill, exitFill, sideCost, netPL, netRiskReward, RISK_PER_TRADE, MAX_POS_FRACTION } from '../lib/paperStats.js';
import { getMarketStatus } from '../utils/marketStatus.js';

/**
 * MarketContext
 * -------------
 * Central data layer for the renderer. Responsibilities:
 *   - Poll the live market-watch snapshot on an interval (no UI freeze: it's an
 *     async IPC call; React state updates when it resolves).
 *   - Expose rows, market status, errors, and persistence (watchlist/settings).
 *   - Provide getAnalysis(symbol): fetch EOD (+intraday VWAP) once, run the AI
 *     engine, and cache the result for a few minutes so the scanner, detail
 *     view, and assistant all reuse it instead of re-fetching.
 *
 * If window.psx is missing (i.e. the page is opened in a plain browser instead
 * of through Electron) we surface a clear message instead of fabricating data.
 */

// Singleton context. In the packed Electron build (file://) this module can be
// EVALUATED TWICE (a Capacitor dynamic-import chunk re-runs shared modules),
// which would create two separate `createContext` objects — the Provider using
// one and consumers the other, so `useMarket()` returns null and the whole app
// renders a blank black screen. Caching the context on `globalThis` guarantees
// every evaluation shares the SAME context object, so it can never desync.
const MarketContext = (globalThis.__PSX_MARKET_CTX__ || (globalThis.__PSX_MARKET_CTX__ = createContext(null)));
export const useMarket = () => useContext(MarketContext);

const hasBridge = typeof window !== 'undefined' && !!window.psx;
const ANALYSIS_TTL_MS = 5 * 60 * 1000;
const OPP_SCAN_LIMIT = 60;

export const ALERT_TYPES = [
  { id: 'price_above', label: 'Price ≥', unit: 'PKR' },
  { id: 'price_below', label: 'Price ≤', unit: 'PKR' },
  { id: 'pct_above', label: 'Daily change % ≥', unit: '%' },
  { id: 'pct_below', label: 'Daily change % ≤', unit: '%' },
  { id: 'vol_above', label: 'Volume ≥ (spike)', unit: 'shares' },
];

/** Evaluate one alert against a live row. Returns true when the condition is met. */
function checkAlert(al, row) {
  switch (al.type) {
    case 'price_above': return row.current != null && row.current >= al.value;
    case 'price_below': return row.current != null && row.current <= al.value;
    case 'pct_above': return row.changePct != null && row.changePct >= al.value;
    case 'pct_below': return row.changePct != null && row.changePct <= al.value;
    case 'vol_above': return row.volume != null && row.volume >= al.value;
    default: return false;
  }
}

function alertMessage(al, row) {
  const label = (ALERT_TYPES.find((t) => t.id === al.type) || {}).label || al.type;
  return `${al.symbol}: ${label} ${al.value} — now ${al.type.startsWith('vol') ? row.volume : al.type.startsWith('pct') ? `${row.changePct?.toFixed(2)}%` : row.current}`;
}

/** Short, dependency-free alert beep via the Web Audio API (no external file). */
function playBeep() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain); gain.connect(ctx.destination);
    osc.type = 'sine'; osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.3, ctx.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5);
    osc.start(); osc.stop(ctx.currentTime + 0.5);
    osc.onended = () => ctx.close();
  } catch (e) { /* audio not available */ }
}

export function MarketProvider({ children }) {
  const [rows, setRows] = useState([]);
  const [fetchedAt, setFetchedAt] = useState(null);
  const [error, setError] = useState(hasBridge ? null : 'Not running inside the desktop app. Launch with "npm run dev" so the Electron backend can fetch live PSX data.');
  const [loading, setLoading] = useState(true);
  const [watchlist, setWatchlistState] = useState([]);
  const [settings, setSettings] = useState({ refreshSeconds: 10, soundAlerts: true, desktopNotifications: true, aiProvider: 'local', claudeApiKey: '', claudeModel: 'claude-haiku-5-5' });
  const [alerts, setAlertsState] = useState([]);
  const [journal, setJournalState] = useState([]);
  const journalRef = useRef([]);
  useEffect(() => { journalRef.current = journal; }, [journal]);
  const [holdings, setHoldingsState] = useState([]);
  const holdingsRef = useRef([]);
  useEffect(() => { holdingsRef.current = holdings; }, [holdings]);
  const [paper, setPaperState] = useState(null);
  const paperRef = useRef(null);
  useEffect(() => { paperRef.current = paper; }, [paper]);
  const [shortTerm, setShortTermState] = useState([]);
  const shortTermRef = useRef([]);
  useEffect(() => { shortTermRef.current = shortTerm; }, [shortTerm]);
  const alertsRef = useRef([]);
  const settingsRef = useRef(settings);
  useEffect(() => { alertsRef.current = alerts; }, [alerts]);
  useEffect(() => { settingsRef.current = settings; }, [settings]);

  const analysisCache = useRef(new Map()); // symbol -> { at, value }
  const indexCache = useRef({ at: 0, series: null }); // KSE-100 EOD, cached
  // Keep a ref of rows so getAnalysis (a stable callback) always sees the latest snapshot.
  const rowsRef = useRef(rows);
  useEffect(() => { rowsRef.current = rows; }, [rows]);

  // --- Daily OHLC recorder ---------------------------------------------------
  // PSX gives NO historical OHLC (only close), so we ACCUMULATE today's O/H/L/C
  // from the live market-watch snapshot. Over a few weeks this builds a real
  // OHLC history → enables ATR / volatility-based stops later. Saves at most
  // once every 10 min, and only during a live trading session (so weekends don't
  // write spurious bars). Today's bar is overwritten in place each save.
  const lastOhlcSaveRef = useRef(0);
  useEffect(() => {
    if (!hasBridge || !window.psx.recordOhlc) return;
    const rws = rowsRef.current;
    if (!rws || !rws.length) return;
    if (!getMarketStatus().open) return;               // only capture valid session data
    const now = Date.now();
    if (now - lastOhlcSaveRef.current < 10 * 60 * 1000) return;
    lastOhlcSaveRef.current = now;
    const d = new Date(now + 5 * 3600 * 1000).toISOString().slice(0, 10); // PKT date
    const bars = rws
      .filter((r) => !r.isDebt && r.current != null && (r.volume || 0) > 0)
      .map((r) => ({ symbol: r.symbol, d, o: r.open, h: r.high, l: r.low, c: r.current, v: r.volume }));
    if (bars.length) window.psx.recordOhlc(bars).catch(() => {});
  }, [rows]);

  // Fetch (and cache for 30 min) the KSE-100 series used for relative strength.
  const getIndexSeries = useCallback(async () => {
    if (!hasBridge) return null;
    if (indexCache.current.series && Date.now() - indexCache.current.at < 30 * 60 * 1000) return indexCache.current.series;
    const res = await window.psx.getEod('KSE100');
    const series = res.ok ? res.data : null;
    indexCache.current = { at: Date.now(), series };
    return series;
  }, []);

  // Index quote (KSE-100 / KMI-30 etc.) — value, change vs previous close, and
  // the last data date, from the real EOD series. Cached 5 min.
  const indexQuoteCache = useRef(new Map()); // symbol -> { at, summary }
  const getIndexQuote = useCallback(async (symbol) => {
    if (!hasBridge) return null;
    const c = indexQuoteCache.current.get(symbol);
    if (c && Date.now() - c.at < 5 * 60 * 1000) return c.summary;
    const res = await window.psx.getEod(symbol);
    if (!res.ok || !Array.isArray(res.data) || !res.data.length) return null;
    const s = res.data; // ascending by time
    const last = s[s.length - 1];
    const prev = last.prevClose != null ? last.prevClose : (s.length > 1 ? s[s.length - 2].close : null);
    const change = prev != null ? last.close - prev : null;
    const summary = { symbol, value: last.close, prev, change, changePct: prev ? (change / prev) * 100 : null, date: last.time };
    indexQuoteCache.current.set(symbol, { at: Date.now(), summary });
    return summary;
  }, []);

  // KSE-100 % return SINCE a given timestamp — the benchmark the paper bot must
  // beat. Finds the index close on/just after the run start and compares to the
  // latest. Handles EOD time in seconds OR ms. Returns a % number or null.
  const getKse100Return = useCallback(async (sinceTs) => {
    if (!hasBridge || !sinceTs) return null;
    try {
      const series = await getIndexSeries();
      if (!Array.isArray(series) || series.length < 2) return null;
      const ms = (t) => (t < 1e12 ? t * 1000 : t);
      const pts = series.filter((p) => p && p.close != null).map((p) => ({ t: ms(p.time), c: p.close }));
      const latest = pts[pts.length - 1].c;
      // first bar on/after the run start; else the nearest bar before it
      let startClose = null;
      for (const p of pts) { if (p.t >= sinceTs) { startClose = p.c; break; } }
      if (startClose == null) { const before = pts.filter((p) => p.t < sinceTs); startClose = before.length ? before[before.length - 1].c : pts[0].c; }
      if (!startClose) return null;
      return ((latest - startClose) / startClose) * 100;
    } catch (e) { return null; }
  }, [getIndexSeries]);

  // Live sector strength for a given sector, from the current snapshot rows.
  const computeSectorStrength = useCallback((sectorName) => {
    if (!sectorName) return null;
    const peers = rowsRef.current.filter((r) => r.sectorName === sectorName && r.changePct != null && !r.isDebt);
    if (!peers.length) return null;
    let wsum = 0; let vol = 0; let adv = 0;
    for (const r of peers) { const w = r.volume || 1; wsum += r.changePct * w; vol += w; if (r.changePct > 0) adv++; }
    return { name: sectorName, avgChange: vol ? wsum / vol : 0, breadth: (adv / peers.length) * 100, count: peers.length };
  }, []);

  // --- Load persisted state once ---
  useEffect(() => {
    if (!hasBridge) return;
    window.psx.getState().then((res) => {
      if (res.ok) {
        setWatchlistState(res.data.watchlist || []);
        setSettings({ refreshSeconds: 10, soundAlerts: true, desktopNotifications: true, aiProvider: 'local', claudeApiKey: '', claudeModel: 'claude-haiku-5-5', ...(res.data.settings || {}) });
        setAlertsState(res.data.alerts || []);
        setRadarLogState(pruneLog(res.data.radarLog || []));
        setJournalState(res.data.journal || []);
        setHoldingsState(res.data.holdings || []);
        setPaperState(res.data.paper || null);
        setShortTermState(res.data.shortTerm || []);
      }
    });
  }, []);

  // --- Poll the market snapshot ---
  const refresh = useCallback(async () => {
    if (!hasBridge) { setLoading(false); return; }
    const res = await window.psx.getMarketWatch();
    if (res.ok) {
      setRows(res.data.rows);
      setFetchedAt(res.data.fetchedAt);
      setError(null);
    } else {
      setError(res.error || 'Data unavailable from source.');
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    refresh();
    const sec = Math.max(5, settings.refreshSeconds || 10);
    const id = setInterval(refresh, sec * 1000);
    return () => clearInterval(id);
  }, [refresh, settings.refreshSeconds]);

  // --- Analysis with caching ---
  const getAnalysis = useCallback(async (symbol) => {
    if (!hasBridge) return null;
    const cached = analysisCache.current.get(symbol);
    if (cached && Date.now() - cached.at < ANALYSIS_TTL_MS) return cached.value;

    const snapshot = rowsRef.current.find((r) => r.symbol === symbol) || { symbol };
    const eodRes = await window.psx.getEod(symbol);
    if (!eodRes.ok) {
      const value = { ok: false, status: 'error', message: 'Data unavailable from source.', detail: eodRes.error };
      analysisCache.current.set(symbol, { at: Date.now(), value });
      return value;
    }
    // Intraday VWAP + tape (both from the same real tick fetch); faithful.
    let vwap = null; let tape = null;
    try {
      const intr = await window.psx.getIntraday(symbol);
      if (intr.ok) { vwap = vwapFromTicks(intr.data); tape = analyzeTape(intr.data); }
    } catch (e) { /* intraday optional */ }

    // Relative strength vs KSE-100 and live sector strength (both faithful).
    const indexSeries = await getIndexSeries().catch(() => null);
    const sectorStrength = computeSectorStrength(snapshot.sectorName);

    const value = analyze({ snapshot, eod: eodRes.data, intradayVwap: vwap, indexSeries, sectorStrength });

    // Veteran-trader decision layer: market regime + Weinstein stage + setup + conviction.
    if (value.ok) {
      const closes = eodRes.data.map((d) => d.close).filter((v) => v != null);
      const regime = marketRegime((indexSeries || []).map((d) => d.close));
      Object.assign(value, applyStrategy(value, closes, regime));
      value.tape = tape; // today's large-trade (accumulation/distribution) read
    }

    analysisCache.current.set(symbol, { at: Date.now(), value });
    return value;
  }, [getIndexSeries, computeSectorStrength]);

  // --- Next-Day Watchlist (end-of-day scan) — stocks that closed strong on
  // volume today AND have a constructive chart, to WATCH/buy tomorrow. ---
  const [nextDay, setNextDay] = useState({ list: [], scannedAt: null, scanning: false, progress: 0 });
  const nextDayScanningRef = useRef(false);

  const runNextDayScan = useCallback(async () => {
    if (nextDayScanningRef.current) return;
    nextDayScanningRef.current = true;
    setNextDay((o) => ({ ...o, scanning: true, progress: 0, list: [] }));

    // Candidates: up on the day, liquid, and CLOSED STRONG (in the upper part of
    // the day's range) — the classic "closed near the high on volume" tell.
    const equity = rowsRef.current
      .filter((r) => !r.isDebt && r.current != null && (r.volume || 0) >= 50000 && (r.changePct || 0) > 0)
      .map((r) => {
        const cs = (r.high != null && r.low != null && r.high > r.low) ? (r.current - r.low) / (r.high - r.low) : 0.5;
        return { r, closeStrength: cs };
      })
      .filter((x) => x.closeStrength >= 0.55)
      .sort((a, b) => (b.r.volume || 0) - (a.r.volume || 0))
      .slice(0, 60);

    const found = [];
    for (let i = 0; i < equity.length; i++) {
      const { r, closeStrength } = equity[i];
      // eslint-disable-next-line no-await-in-loop
      const a = await getAnalysis(r.symbol);
      setNextDay((o) => ({ ...o, progress: Math.round(((i + 1) / equity.length) * 100) }));
      if (!a || !a.ok || a.stage?.stage === 4 || a.bullishProbability < 55 || !a.levels) continue;
      const relVol = a.metrics?.volRatio || 0;
      let score = a.conviction * 0.5 + closeStrength * 100 * 0.2 + (Math.min(relVol, 3) / 3) * 100 * 0.2 + (Math.min(Math.max(r.changePct || 0, 0), 5) / 5) * 100 * 0.1;

      // --- Robustness upgrades (reduce false positives; can't remove gap risk) ---
      const flags = [];
      // 1) Tape: was the strong close backed by big BUYING, or was it distribution?
      if (a.tape) {
        if (a.tape.bias === 'buy') score += 8;
        else if (a.tape.bias === 'sell') { score -= 25; flags.push(`Closed up but big SELLING dominated today (${a.tape.buyPct}% buy) — accumulation not confirmed; treat with caution.`); }
      }
      // 2) PSX ±10% circuit: near the upper lock -> may open locked or snap back.
      if ((r.changePct || 0) >= 9.5) { score -= 12; flags.push('Closed near the +10% circuit limit — it may open locked or reverse tomorrow; do not chase the open.'); }
      // 3) Overextended: price already far above its buy zone -> poor entry risk.
      if (a.levels && r.current > a.levels.buyZone[1] * 1.03) { score -= 6; flags.push('Extended above the buy zone — wait for a pullback rather than chasing.'); }

      // 4) COSTS-AWARE R:R — a setup that looks fine gross can be a loser once
      // brokerage/fees/slippage + CGT are taken out. Demote a sub-1 net R:R.
      let rr = null;
      if (a.levels && a.levels.buyZone && a.levels.targets?.[0]) {
        const buy = (a.levels.buyZone[0] + a.levels.buyZone[1]) / 2;
        rr = netRiskReward({ buy, stop: a.levels.stopLoss, target: a.levels.targets[0].price });
        if (rr && rr.netRR < 1) { score -= 15; flags.push(`After real costs the reward:risk is only ${rr.netRR.toFixed(2)}:1 (gross ${rr.grossRR.toFixed(1)}:1) — not worth the risk once fees + CGT are paid.`); }
      }

      // 5) P/E BADGE + soft warning (NOT a hard reject — PSX omits P/E for some
      // good blue-chips, and this is a short-term momentum trade anyway).
      let pe = null;
      if (hasBridge && window.psx.getFundamentals) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const fr = await window.psx.getFundamentals(r.symbol);
          const fd = (fr && fr.data ? fr.data : fr) || {};
          if (fd.ok) pe = fd.pe;
        } catch (e) { /* optional */ }
      }
      if (pe != null && (pe <= 0 || pe > 40)) { score -= 5; flags.push(pe <= 0 ? 'Loss-making (no positive P/E) — momentum trade only, not an investment.' : `Fundamentally expensive (P/E ${pe.toFixed(0)}) — momentum trade only, keep it short.`); }

      score = Math.round(Math.max(0, Math.min(100, score)));
      found.push({ symbol: r.symbol, name: r.name, changePct: r.changePct, closeStrength: Math.round(closeStrength * 100), relVol, score, tape: a.tape, flags, pe, rr, a });
      setNextDay((o) => ({ ...o, list: [...found].sort((x, y) => y.score - x.score).slice(0, 6) }));
    }
    setNextDay((o) => ({ ...o, list: found.sort((x, y) => y.score - x.score).slice(0, 6), scanning: false, scannedAt: Date.now() }));
    nextDayScanningRef.current = false;
  }, [getAnalysis]);

  // --- Investment Planner (horizon-based): 1M / 3M / 6M / 1Y ---
  const [planner, setPlanner] = useState({ horizon: '3M', list: [], scanning: false, progress: 0, scannedAt: null });
  const plannerScanningRef = useRef(false);

  const runPlannerScan = useCallback(async (horizon) => {
    if (plannerScanningRef.current) return;
    plannerScanningRef.current = true;
    setPlanner((o) => ({ ...o, horizon, scanning: true, progress: 0, list: [] }));
    const equity = rowsRef.current
      .filter((r) => !r.isDebt && r.current != null && (r.volume || 0) >= 50000)
      .sort((a, b) => (b.volume || 0) - (a.volume || 0)).slice(0, 60);
    const found = [];
    for (let i = 0; i < equity.length; i++) {
      const r = equity[i];
      // eslint-disable-next-line no-await-in-loop
      const a = await getAnalysis(r.symbol);
      setPlanner((o) => ({ ...o, progress: Math.round(((i + 1) / equity.length) * 100) }));
      if (!a || !a.ok) continue;
      const fit = horizonFit(a, horizon);
      if (fit.ok) {
        found.push({ symbol: r.symbol, name: r.name, changePct: r.changePct, score: fit.score, why: fit.why, a });
        setPlanner((o) => ({ ...o, list: [...found].sort((x, y) => y.score - x.score).slice(0, 8) }));
      }
    }
    setPlanner((o) => ({ ...o, list: found.sort((x, y) => y.score - x.score).slice(0, 8), scanning: false, scannedAt: Date.now() }));
    plannerScanningRef.current = false;
  }, [getAnalysis]);

  // --- Buy Signals: "buy-the-dip turn in an uptrend" for watchlist + market ---
  const [buySignals, setBuySignals] = useState({ watch: [], fresh: [], scanning: false, progress: 0, scannedAt: null });
  const buySignalScanningRef = useRef(false);

  // Shared "reality check" for a buy candidate: scan its own recent PSX filings
  // for corporate actions (rights issue etc.) and read today's tape. Returns a
  // list of { severity, type, text }. Cached briefly per symbol.
  const corpCache = useRef(new Map()); // symbol -> { at, warnings }
  const realWorldWarnings = useCallback(async (sym, a) => {
    const warnings = [];
    let corp = { hits: [] };
    const cached = corpCache.current.get(sym);
    if (cached && Date.now() - cached.at < 30 * 60 * 1000) {
      corp = cached.corp;
    } else if (hasBridge) {
      try {
        const ann = await window.psx.getAnnouncements({ type: 'C', count: 12, symbol: sym });
        if (ann.ok) {
          const items = (ann.data.items || []).filter((i) => !i.symbol || i.symbol === sym);
          corp = detectCorporateAction({ items });
        }
      } catch (e) { /* filings optional; degrade gracefully */ }
      corpCache.current.set(sym, { at: Date.now(), corp });
    }
    for (const h of corp.hits) warnings.push({ severity: h.severity, type: h.type, text: `${h.type} — ${h.note}`, date: h.date });
    const tw = tapeWarning(a?.tape);
    if (tw) warnings.push({ severity: 'high', type: 'Tape', text: tw });
    // SHARP DROP / CIRCUIT: a ~−10% day is almost always news or a corporate
    // action the chart can't see — never a "buy the dip". Gate it everywhere.
    const todayPct = a?.metrics?.todayChangePct;
    if (todayPct != null && todayPct <= -7) {
      warnings.push({ severity: 'high', type: 'Sharp drop', text: `Down ${Math.abs(todayPct).toFixed(1)}% today${todayPct <= -9.5 ? ' (at/near the −10% lower circuit — may be frozen)' : ''} — likely news/corporate action. Find out why before any buy.` });
    }
    return warnings;
  }, [hasBridge]);

  const runBuySignalScan = useCallback(async () => {
    if (buySignalScanningRef.current) return;
    buySignalScanningRef.current = true;
    setBuySignals((o) => ({ ...o, scanning: true, progress: 0, watch: [], fresh: [] }));
    const wl = watchlistRef.current;
    const universe = rowsRef.current
      .filter((r) => !r.isDebt && r.current != null && (r.volume || 0) >= 50000)
      .sort((a, b) => (b.volume || 0) - (a.volume || 0)).slice(0, 60).map((r) => r.symbol);
    const symbols = Array.from(new Set([...wl, ...universe]));
    const watch = []; const fresh = [];
    for (let i = 0; i < symbols.length; i++) {
      const sym = symbols[i];
      // eslint-disable-next-line no-await-in-loop
      const a = await getAnalysis(sym);
      setBuySignals((o) => ({ ...o, progress: Math.round(((i + 1) / symbols.length) * 100) }));
      if (!a || !a.ok) continue;
      const sig = buyTurnSignal(a);
      if (!sig.ok) continue;
      // Real-world gates the chart can't see: corporate actions (rights issue,
      // de-listing, etc.) from the stock's OWN recent filings, plus today's tape
      // (distribution). Only run for the few finalists, so it stays fast.
      const warnings = await realWorldWarnings(sym, a);
      const risky = warnings.some((w) => w.severity === 'high');
      const row = rowsRef.current.find((r) => r.symbol === sym) || {};
      const entry = { symbol: sym, name: row.name, changePct: row.changePct, score: risky ? Math.max(0, a.conviction - 45) : a.conviction, reasons: sig.reasons, caution: sig.caution, warnings, risky, a };
      if (wl.includes(sym)) watch.push(entry); else fresh.push(entry);
      setBuySignals((o) => ({ ...o, watch: [...watch].sort((x, y) => y.score - x.score), fresh: [...fresh].sort((x, y) => y.score - x.score) }));
    }
    setBuySignals((o) => ({ ...o, watch: watch.sort((x, y) => y.score - x.score), fresh: fresh.sort((x, y) => y.score - x.score), scanning: false, scannedAt: Date.now() }));
    buySignalScanningRef.current = false;
  }, [getAnalysis, realWorldWarnings]);

  // Proactive watchlist BUY-CALL alerts: every few minutes, check watchlist
  // stocks; when one turns into a buy-the-dip signal, fire a desktop + sound
  // alert (once per symbol per 6h). Watchlist is small, so this is light.
  const buyAlertedRef = useRef(new Map());
  useEffect(() => {
    if (!hasBridge) return undefined;
    const check = async () => {
      for (const sym of watchlistRef.current) {
        // eslint-disable-next-line no-await-in-loop
        const a = await getAnalysis(sym).catch(() => null);
        if (!a || !a.ok) continue;
        const sig = buyTurnSignal(a);
        const last = buyAlertedRef.current.get(sym) || 0;
        if (sig.ok && Date.now() - last > 6 * 3600 * 1000) {
          // Don't fire a buy alert on a stock with a rights issue / de-listing /
          // distribution — the same reality check the scan uses.
          // eslint-disable-next-line no-await-in-loop
          const warnings = await realWorldWarnings(sym, a);
          if (warnings.some((w) => w.severity === 'high')) { buyAlertedRef.current.set(sym, Date.now()); continue; }
          buyAlertedRef.current.set(sym, Date.now());
          if (settingsRef.current.desktopNotifications) window.psx.notify('📈 Buy signal', `${sym} turned up in an uptrend — ${sig.reasons[0]}. Open it to see the plan.`);
          if (settingsRef.current.soundAlerts) playBeep();
        }
      }
    };
    const id = setInterval(check, 3 * 60 * 1000);
    return () => clearInterval(id);
  }, [getAnalysis, realWorldWarnings]);

  // Broad-market regime (KSE-100) for a top-level banner.
  const getRegime = useCallback(async () => {
    const series = await getIndexSeries().catch(() => null);
    return marketRegime((series || []).map((d) => d.close));
  }, [getIndexSeries]);

  // --- Top Picks scan: state lives here so results PERSIST across tab switches ---
  const [opportunities, setOpportunities] = useState({ list: [], scannedAt: null, scanning: false, progress: 0, regime: null });
  const oppScanningRef = useRef(false);

  const runOpportunityScan = useCallback(async () => {
    if (oppScanningRef.current) return;
    oppScanningRef.current = true;
    const regime = await getRegime();
    setOpportunities((o) => ({ ...o, scanning: true, progress: 0, list: [], regime }));

    const equity = rowsRef.current.filter((r) => !r.isDebt && r.current != null && (r.volume || 0) > 0);
    const candidates = [...equity].sort((a, b) => (b.volume || 0) - (a.volume || 0)).slice(0, OPP_SCAN_LIMIT);

    // Clean picks rank above ones with a real-world red flag (rights issue,
    // distribution, etc.), so the top of the list is always the vetted calls.
    const rankKey = (p) => p.a.conviction - (p.risky ? 60 : 0);
    const found = [];
    for (let i = 0; i < candidates.length; i++) {
      const r = candidates[i];
      // eslint-disable-next-line no-await-in-loop
      const a = await getAnalysis(r.symbol);
      setOpportunities((o) => ({ ...o, progress: Math.round(((i + 1) / candidates.length) * 100) }));
      if (a && a.ok && a.conviction >= 55 && a.bullishProbability >= 55 && a.stage?.stage !== 4 && !a.conflict) {
        // eslint-disable-next-line no-await-in-loop
        const warnings = await realWorldWarnings(r.symbol, a);
        const risky = warnings.some((w) => w.severity === 'high');
        found.push({ symbol: r.symbol, name: r.name, changePct: r.changePct, warnings, risky, a });
        const sorted = [...found].sort((x, y) => rankKey(y) - rankKey(x));
        setOpportunities((o) => ({ ...o, list: sorted }));
      }
    }
    setOpportunities((o) => ({ ...o, list: found.sort((x, y) => rankKey(y) - rankKey(x)), scanning: false, scannedAt: Date.now() }));
    oppScanningRef.current = false;
  }, [getRegime, getAnalysis, realWorldWarnings]);

  // --- Uptrend Alerts scan: which shares are ENTERING an uptrend vs already IN
  //     one, each with target + stop. In-app panel only (no desktop
  //     notification). State persists across tab switches. ---
  const [uptrend, setUptrend] = useState({ starting: [], confirmed: [], scannedAt: null, scanning: false, progress: 0 });
  const uptrendScanningRef = useRef(false);

  const runUptrendScan = useCallback(async () => {
    if (uptrendScanningRef.current) return;
    uptrendScanningRef.current = true;
    setUptrend((u) => ({ ...u, scanning: true, progress: 0, starting: [], confirmed: [] }));

    const equity = rowsRef.current.filter((r) => !r.isDebt && r.current != null && (r.volume || 0) > 0);
    const candidates = [...equity].sort((a, b) => (b.volume || 0) - (a.volume || 0)).slice(0, OPP_SCAN_LIMIT);

    const starting = [];
    const confirmed = [];
    for (let i = 0; i < candidates.length; i++) {
      const r = candidates[i];
      // eslint-disable-next-line no-await-in-loop
      const a = await getAnalysis(r.symbol);
      setUptrend((u) => ({ ...u, progress: Math.round(((i + 1) / candidates.length) * 100) }));
      if (!a || !a.ok) continue;
      const st = uptrendState(a);
      if (!st) continue;
      // eslint-disable-next-line no-await-in-loop
      const warnings = await realWorldWarnings(r.symbol, a);
      const risky = warnings.some((w) => w.severity === 'high');
      if (risky) continue; // don't flag a rights-issue / de-listing stock as an uptrend
      const item = {
        symbol: r.symbol, name: r.name, changePct: r.changePct, price: a.price,
        state: st, levels: a.levels || null, stageLabel: a.stage?.label || '',
        rs: a.relativeStrength?.label || '', conviction: a.conviction,
      };
      if (st.phase === 'confirmed') confirmed.push(item); else starting.push(item);
      const sortFn = (x, y) => (y.state.score || 0) - (x.state.score || 0);
      setUptrend((u) => ({ ...u, starting: [...starting].sort(sortFn), confirmed: [...confirmed].sort(sortFn) }));
    }
    const sortFn = (x, y) => (y.state.score || 0) - (x.state.score || 0);
    setUptrend({ starting: starting.sort(sortFn), confirmed: confirmed.sort(sortFn), scanning: false, progress: 100, scannedAt: Date.now() });
    uptrendScanningRef.current = false;
  }, [getAnalysis, realWorldWarnings]);

  // --- Pick Board: real-time, 3-TIER picks (Blue-chip / Mid / Penny kept
  //     SEPARATE). For each tier it surfaces the best A-grade setups with a REAL
  //     entry zone, target (from actual resistance structure), stop and R:R —
  //     the stuff the trader executes himself. Targets come from a.levels
  //     (computeTradeLevels), never a made-up number. State persists across tabs.
  const [pickBoard, setPickBoard] = useState({ blue: [], mid: [], penny: [], scannedAt: null, scanning: false, progress: 0, regime: null });
  const pickScanningRef = useRef(false);

  const runPickBoard = useCallback(async () => {
    if (pickScanningRef.current) return;
    pickScanningRef.current = true;
    const regime = await getRegime();
    setPickBoard((p) => ({ ...p, scanning: true, progress: 0, blue: [], mid: [], penny: [], regime }));

    const rows = rowsRef.current;
    // Pre-filter each tier from the LIVE snapshot, then analyse only the most
    // liquid, sanely-moving names (not crashing, not already parabolic).
    const sane = (r) => r && r.current != null && (r.volume || 0) > 0 && !r.isETF
      && r.changePct != null && r.changePct > -4 && r.changePct < 7;   // skip crash / circuit extremes
    const buckets = { blue: [], mid: [], penny: [] };
    for (const r of rows) {
      if (!sane(r)) continue;
      const t = classifyTier(r);
      if (!t) continue;
      buckets[t.key].push(r);
    }
    // Most liquid first; cap each tier so the scan stays responsive.
    const CAP = { blue: 14, mid: 12, penny: 8 };
    for (const k of Object.keys(buckets)) {
      buckets[k] = buckets[k].sort((a, b) => ((b.volume || 0) * b.current) - ((a.volume || 0) * a.current)).slice(0, CAP[k]);
    }
    const order = ['blue', 'mid', 'penny'];
    const total = order.reduce((s, k) => s + buckets[k].length, 0) || 1;
    let done = 0;
    const results = { blue: [], mid: [], penny: [] };

    for (const key of order) {
      for (const r of buckets[key]) {
        // eslint-disable-next-line no-await-in-loop
        const a = await getAnalysis(r.symbol).catch(() => null);
        done += 1;
        setPickBoard((p) => ({ ...p, progress: Math.round((done / total) * 100) }));
        if (!a || !a.ok) continue;
        // Must be a real long setup: not a down-trend, has structure-based levels
        // (real target + stop + R:R), decent conviction, buyers not fleeing.
        if (a.stage?.stage === 4) continue;
        if (!a.levels || !a.levels.targets || !a.levels.targets.length) continue;
        if ((a.conviction ?? 0) < 52) continue;
        if (a.tape && a.tape.bias === 'sell') continue;
        // eslint-disable-next-line no-await-in-loop
        const warnings = await realWorldWarnings(r.symbol, a);
        if (warnings.some((w) => w.severity === 'high')) continue;  // news/circuit red flag → drop

        // Attach fundamentals (P/E + market cap) for the qualifying pick — the
        // service caches 6h so this is cheap. Direct bridge call (not the memoised
        // wrapper) to avoid a declaration-order dependency.
        let pe = null, marketCap = null;
        if (hasBridge && window.psx.getFundamentals) {
          try {
            // eslint-disable-next-line no-await-in-loop
            const fr = await window.psx.getFundamentals(r.symbol);
            const fd = (fr && fr.data ? fr.data : fr) || {};
            if (fd.ok) { pe = fd.pe; marketCap = fd.marketCap; }
          } catch (e) { /* fundamentals optional */ }
        }
        const tgt = a.levels.targets[0]?.price;
        const upsidePct = (tgt != null && a.price) ? ((tgt - a.price) / a.price) * 100 : null;
        const tags = [
          a.stage?.label || null,
          /Outperforming/.test(a.relativeStrength?.label || '') ? 'Beats KSE-100' : null,
          a.bullishProbability != null ? `${a.bullishProbability}% bull` : null,
          a.tape?.buyPct != null ? `tape ${a.tape.buyPct}% buy` : null,
        ].filter(Boolean);
        results[key].push({
          symbol: r.symbol, name: r.name, sectorName: r.sectorName, price: a.price,
          changePct: r.changePct, tier: key,
          levels: a.levels, conviction: a.conviction, bullishProbability: a.bullishProbability,
          stageLabel: a.stage?.label || '', rs: a.relativeStrength?.label || '',
          riskReward: a.levels.riskReward, upsidePct, tags,
          traderCall: a.traderCall, warnings, pe, marketCap,
        });
        const sortFn = (x, y) => (y.conviction || 0) - (x.conviction || 0);
        const snapshot = { ...results, blue: [...results.blue].sort(sortFn), mid: [...results.mid].sort(sortFn), penny: [...results.penny].sort(sortFn) };
        setPickBoard((p) => ({ ...p, ...snapshot }));
      }
    }
    const sortFn = (x, y) => (y.conviction || 0) - (x.conviction || 0);
    setPickBoard({
      blue: results.blue.sort(sortFn).slice(0, 6),
      mid: results.mid.sort(sortFn).slice(0, 6),
      penny: results.penny.sort(sortFn).slice(0, 5),
      scanning: false, progress: 100, scannedAt: Date.now(), regime,
    });
    pickScanningRef.current = false;
  }, [getRegime, getAnalysis, realWorldWarnings]);

  // Load the regime once for the banner even before the first scan.
  useEffect(() => {
    if (!hasBridge) return;
    getRegime().then((regime) => setOpportunities((o) => (o.regime ? o : { ...o, regime })));
  }, [getRegime]);

  // --- Watchlist ---
  const toggleWatch = useCallback((symbol) => {
    setWatchlistState((prev) => {
      const next = prev.includes(symbol) ? prev.filter((s) => s !== symbol) : [...prev, symbol];
      if (hasBridge) window.psx.setWatchlist(next);
      return next;
    });
  }, []);

  const updateSettings = useCallback((patch) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      if (hasBridge) window.psx.setSettings(patch);
      return next;
    });
  }, []);

  // --- Alerts CRUD ---
  const persistAlerts = useCallback((next) => {
    setAlertsState(next);
    if (hasBridge) window.psx.setAlerts(next);
  }, []);

  const addAlert = useCallback((alert) => {
    const id = `${alert.symbol}-${alert.type}-${alertsRef.current.length}-${Math.round(performance.now())}`;
    persistAlerts([...alertsRef.current, { ...alert, id, createdAt: Date.now(), triggeredAt: null }]);
  }, [persistAlerts]);

  const removeAlert = useCallback((id) => { persistAlerts(alertsRef.current.filter((a) => a.id !== id)); }, [persistAlerts]);
  const rearmAlert = useCallback((id) => { persistAlerts(alertsRef.current.map((a) => (a.id === id ? { ...a, triggeredAt: null } : a))); }, [persistAlerts]);

  // --- Live Momentum Radar: intraday price+volume spike detection ---
  // Compares each fresh snapshot to the previous one to catch a stock that is
  // suddenly rising on a burst of volume and making a new intraday high — the
  // "20 -> 20.50 with volume" scenario. Runs only during market hours.
  const [radar, setRadar] = useState({ list: [], updatedAt: null, active: false, warming: true });
  const prevSnapRef = useRef(new Map());     // symbol -> { current, volume }
  const volHistRef = useRef(new Map());      // symbol -> recent per-interval volume deltas
  const radarAlertedRef = useRef(new Map()); // symbol -> last alert time (cooldown)

  // Radar scope: 'all' (whole market) or 'watchlist' (only the user's watchlist).
  const [radarMode, setRadarMode] = useState('all');
  const radarModeRef = useRef('all');
  const watchlistRef = useRef([]);
  useEffect(() => { radarModeRef.current = radarMode; }, [radarMode]);
  useEffect(() => { watchlistRef.current = watchlist; }, [watchlist]);

  // Persistent rolling history of radar alerts — kept for the last 4 days only.
  const RADAR_RETAIN_MS = 4 * 24 * 3600 * 1000;
  const [radarLog, setRadarLogState] = useState([]);
  const radarLogRef = useRef([]);
  useEffect(() => { radarLogRef.current = radarLog; }, [radarLog]);
  const pruneLog = (log) => { const cut = Date.now() - RADAR_RETAIN_MS; return log.filter((e) => e.at >= cut).slice(0, 1000); };
  const persistRadarLog = useCallback((log) => {
    const pruned = pruneLog(log);
    setRadarLogState(pruned);
    if (hasBridge) window.psx.setRadarLog(pruned);
  }, []);

  const tickCacheRef = useRef(new Map()); // symbol -> { at, ticks }

  // Second stage: for each volume-spike candidate, read the TAPE (intraday ticks)
  // to see whether LARGE players are BUYING or SELLING. Only big-buying names
  // fire a "strong" alert; big-selling ones are shown as distribution to avoid.
  const enrichRadar = useCallback(async (cands, now) => {
    if (!hasBridge || !cands.length) return;
    const enriched = [];
    for (const c of cands) {
      let ticks = null;
      const cached = tickCacheRef.current.get(c.symbol);
      if (cached && now - cached.at < 20000) ticks = cached.ticks;
      else {
        try {
          // eslint-disable-next-line no-await-in-loop
          const res = await window.psx.getIntraday(c.symbol);
          if (res.ok) { ticks = res.data; tickCacheRef.current.set(c.symbol, { at: now, ticks }); }
        } catch (e) { /* tape optional */ }
      }
      enriched.push({ ...c, tape: ticks ? analyzeTape(ticks) : null });
    }
    setRadar((prev) => ({ ...prev, list: enriched, updatedAt: now, active: true }));

    const fired = [];
    for (const h of enriched) {
      if (!h.tape || !(h.tape.bias === 'buy' || (h.tape.buyPct != null && h.tape.buyPct >= 52))) continue; // buyers in control
      const lastA = radarAlertedRef.current.get(h.symbol) || 0;
      if (now - lastA > 5 * 60 * 1000) {
        radarAlertedRef.current.set(h.symbol, now);
        const big = h.tape.biggest;
        const msg = `${h.symbol} @ ${h.price}: LARGE BUYING (${h.tape.buyPct}% buy pressure${big ? `, biggest ${big.volume} sh` : ''}). +${h.dPct.toFixed(2)}% now, vol ${h.surge.toFixed(1)}x.`;
        if (settingsRef.current.desktopNotifications) window.psx.notify('⚡ Big-Buy Momentum', msg);
        if (settingsRef.current.soundAlerts) playBeep();
        fired.push({
          symbol: h.symbol, name: h.name, price: h.price, dPct: h.dPct, surge: h.surge, changePct: h.changePct,
          at: now, buyPct: h.tape.buyPct, biggest: big ? big.volume : null, biggestPrice: big ? big.price : null,
        });
      }
    }
    if (fired.length) persistRadarLog([...fired, ...radarLogRef.current]);
  }, [persistRadarLog]);

  useEffect(() => {
    if (!rows.length) return;
    const status = getMarketStatus();
    const prev = prevSnapRef.current;
    const now = Date.now();
    const candidates = [];
    let haveBaseline = false;

    const wlMode = radarModeRef.current === 'watchlist';
    for (const r of rows) {
      if (r.isDebt || r.current == null || r.volume == null) continue;
      if (wlMode && !watchlistRef.current.includes(r.symbol)) { prev.set(r.symbol, { current: r.current, volume: r.volume }); continue; }
      const p = prev.get(r.symbol);
      if (p) {
        let vDelta = r.volume - p.volume;
        if (vDelta < 0) vDelta = 0;
        const hist = volHistRef.current.get(r.symbol) || [];
        const baseline = hist.length >= 2 ? hist.reduce((a, b) => a + b, 0) / hist.length : 0;
        if (baseline > 0) haveBaseline = true;
        const dPct = p.current ? ((r.current - p.current) / p.current) * 100 : 0;
        const surge = baseline > 0 ? vDelta / baseline : 0;
        const nearHigh = r.high == null || r.current >= r.high * 0.99; // within 1% of the day high
        const liquid = r.volume >= 50000;
        // Interval must trade real money (Rs 2.5L+) — normalises across price levels
        // better than a flat share count (a Rs 3 stock vs a Rs 500 stock).
        if (status.open && dPct >= 0.25 && surge >= 2 && (vDelta * r.current) >= 150000 && nearHigh && liquid) {
          candidates.push({ symbol: r.symbol, name: r.name, price: r.current, dPct, surge, changePct: r.changePct, vDelta, at: now });
        }
        hist.push(vDelta); if (hist.length > 5) hist.shift();
        volHistRef.current.set(r.symbol, hist);
      }
      prev.set(r.symbol, { current: r.current, volume: r.volume });
    }

    if (!status.open) { setRadar({ list: [], updatedAt: now, active: false, warming: false }); return; }

    candidates.sort((a, b) => (b.surge * b.dPct) - (a.surge * a.dPct));
    setRadar({ list: candidates.slice(0, 12), updatedAt: now, active: true, warming: !haveBaseline });
    enrichRadar(candidates.slice(0, 8), now);
  }, [rows, enrichRadar]);

  // --- Alert evaluation: runs whenever fresh rows arrive (background, non-blocking) ---
  useEffect(() => {
    if (!rows.length || !alertsRef.current.length) return;
    let changed = false;
    const next = alertsRef.current.map((al) => {
      if (al.triggeredAt) return al;
      const row = rows.find((r) => r.symbol === al.symbol);
      if (!row || !checkAlert(al, row)) return al;
      changed = true;
      const msg = alertMessage(al, row);
      if (settingsRef.current.desktopNotifications && hasBridge) window.psx.notify('PSX Alert', msg);
      if (settingsRef.current.soundAlerts) playBeep();
      return { ...al, triggeredAt: Date.now(), lastMessage: msg };
    });
    if (changed) persistAlerts(next);
  }, [rows, persistAlerts]);

  // --- Derived equity rows (exclude debt instruments for the equity views) ---
  const equityRows = useMemo(() => rows.filter((r) => !r.isDebt && r.current != null), [rows]);

  // --- Trade Journal (user's own trades; honest track record) ---
  const persistJournal = useCallback((j) => {
    setJournalState(j);
    if (hasBridge) window.psx.setJournal(j);
  }, []);
  const addTrade = useCallback((trade) => {
    const id = `${trade.symbol}-${Math.round(performance.now())}`;
    persistJournal([{ ...trade, id, status: 'open', openedAt: Date.now() }, ...journalRef.current]);
  }, [persistJournal]);
  const closeTrade = useCallback((id, exit) => {
    persistJournal(journalRef.current.map((t) => (t.id === id ? { ...t, status: 'closed', exit, exitAt: Date.now() } : t)));
  }, [persistJournal]);
  const deleteTrade = useCallback((id) => { persistJournal(journalRef.current.filter((t) => t.id !== id)); }, [persistJournal]);

  // --- Portfolio holdings (positions you already own; strategy per holding) ---
  const persistHoldings = useCallback((h) => {
    setHoldingsState(h);
    if (hasBridge) window.psx.setHoldings(h);
  }, []);
  // Each holding keeps its individual BUY LOTS so you can see every purchase
  // (qty @ price @ date) and the weighted-average cost is derived from them.
  const legacyLots = (h) => (h.lots ? h.lots : [{ id: `${h.symbol}-legacy`, qty: h.qty, price: h.avgCost, at: h.addedAt || 0 }]);
  const addHolding = useCallback((holding) => {
    const sym = String(holding.symbol || '').toUpperCase().trim();
    if (!sym || !(holding.qty > 0) || !(holding.avgCost > 0)) return;
    const lot = { id: `${sym}-${Math.round(performance.now())}-${holding.qty}`, qty: holding.qty, price: holding.avgCost, at: holding.at || Date.now() };
    const existing = holdingsRef.current.find((h) => h.symbol === sym);
    let next;
    if (existing) {
      next = holdingsRef.current.map((h) => (h.symbol === sym ? { ...h, lots: [...legacyLots(h), lot] } : h));
    } else {
      next = [{ symbol: sym, lots: [lot], addedAt: Date.now() }, ...holdingsRef.current];
    }
    persistHoldings(next);
  }, [persistHoldings]);
  const removeLot = useCallback((symbol, lotId) => {
    const next = holdingsRef.current
      .map((h) => (h.symbol === symbol ? { ...h, lots: legacyLots(h).filter((l) => l.id !== lotId) } : h))
      .filter((h) => legacyLots(h).length > 0);
    persistHoldings(next);
  }, [persistHoldings]);
  const removeHolding = useCallback((symbol) => {
    persistHoldings(holdingsRef.current.filter((h) => h.symbol !== symbol));
  }, [persistHoldings]);
  const setHoldingStop = useCallback((symbol, stop) => {
    const v = stop != null && Number(stop) > 0 ? Number(stop) : null;
    persistHoldings(holdingsRef.current.map((h) => (h.symbol === symbol ? { ...h, stop: v } : h)));
  }, [persistHoldings]);

  // --- MY SHORT-TERM TRADES — a user-driven trade manager -------------------
  // You buy a stock yourself (symbol + qty + your buy price). The app pulls its
  // strategy plan (Target 1/2/3 + stop) from the SAME engine the rest of the app
  // uses, then manages it live: as each target is reached it lights up and the
  // stop TRAILS up to lock profit; you can hit SELL any time (your choice), and
  // if you do nothing it AUTO-sells at the final target or the (trailing) stop.
  const round2 = (x) => Math.round(Number(x) * 100) / 100;
  const persistShortTerm = useCallback((list) => {
    const arr = Array.isArray(list) ? list.slice(0, 200) : [];
    setShortTermState(arr);
    if (hasBridge) window.psx.setShortTerm(arr);
  }, []);

  const addShortTermTrade = useCallback(async ({ symbol, qty, entry }) => {
    const sym = String(symbol || '').toUpperCase().trim();
    const q = Math.floor(Number(qty));
    const px = Number(entry);
    if (!sym || !(q > 0) || !(px > 0)) return { ok: false, error: 'Symbol, quantity aur buy price theek se daalo.' };
    let targets = []; let stop = null; let conviction = null; let netRR = null; let stage = null; let note = null; let traderCall = null;
    try {
      const a = await getAnalysis(sym).catch(() => null);
      if (a && a.ok) {
        conviction = a.conviction ?? null;
        stage = a.stage?.stage ?? null;
        traderCall = a.traderCall || null;
        if (a.levels && Array.isArray(a.levels.targets) && a.levels.targets.length) {
          targets = a.levels.targets.slice(0, 3).map((t) => round2(t.price));
          stop = round2(a.levels.stopLoss);
          const rr = netRiskReward({ buy: px, stop, target: targets[0] });
          netRR = rr ? rr.netRR : null;
        } else {
          note = a.noLevelsReason || 'Is stock mein confirmed up-trend nahi — targets generic (±%) hain, engine ka plan nahi.';
        }
      }
    } catch (e) { /* analysis optional */ }
    // Fallback ladder so the card always works even without an engine plan.
    if (!targets.length) targets = [round2(px * 1.04), round2(px * 1.08), round2(px * 1.12)];
    if (stop == null) stop = round2(px * 0.95);
    const name = (rowsRef.current.find((r) => r.symbol === sym)?.name) || sym;
    const trade = { id: `${sym}-${Date.now()}`, symbol: sym, name, qty: q, entry: round2(px), origStop: stop, stop, targets, hit: [], trail: false, conviction, netRR, stage, traderCall, note, openedAt: Date.now(), status: 'open' };
    persistShortTerm([trade, ...shortTermRef.current]);
    return { ok: true };
  }, [getAnalysis, persistShortTerm]);

  const sellShortTermTrade = useCallback((id, exitPrice, reason = 'manual sell') => {
    const t = shortTermRef.current.find((x) => x.id === id);
    if (!t || t.status !== 'open') return;
    const exit = Number(exitPrice) > 0 ? round2(exitPrice) : t.entry;
    const pl = round2((exit - t.entry) * t.qty);
    const plNet = round2(netPL(t.entry, exit, t.qty, sideCost(t.entry * t.qty)).pl);
    const closed = { ...t, status: 'closed', exit, exitAt: Date.now(), exitReason: reason, pl, plNet };
    persistShortTerm(shortTermRef.current.map((x) => (x.id === id ? closed : x)));
    paperNotify(pl >= 0 ? '✅ Trade closed — profit' : '⛔ Trade closed — loss', `${t.symbol} ×${t.qty} @ ${exit} · ${pl >= 0 ? '+' : ''}Rs ${Math.round(pl)} (${reason})`);
  }, [persistShortTerm]);

  const setShortTermStop = useCallback((id, stop) => {
    const v = Number(stop) > 0 ? round2(stop) : null;
    persistShortTerm(shortTermRef.current.map((t) => (t.id === id ? { ...t, stop: v } : t)));
  }, [persistShortTerm]);

  const removeShortTermTrade = useCallback((id) => {
    persistShortTerm(shortTermRef.current.filter((t) => t.id !== id));
  }, [persistShortTerm]);

  // Live manager — runs every 30s. Trails the stop as targets print, auto-exits
  // at the final target or the (trailing) stop, and fires desktop/sound alerts.
  useEffect(() => {
    if (!hasBridge) return;
    const check = () => {
      const list = shortTermRef.current;
      if (!list.some((t) => t.status === 'open')) return;
      const mkt = getMarketStatus();
      if (!mkt.open) return; // only act on LIVE prices
      const rows = rowsRef.current;
      const priceOf = (s) => { const r = rows.find((x) => x.symbol === s); return r ? r.current : null; };
      let changed = false;
      const next = list.map((t) => {
        if (t.status !== 'open') return t;
        const px = priceOf(t.symbol);
        if (px == null) return t;
        // 1) STOP (or trailing stop) hit → auto-exit.
        if (t.stop != null && px <= t.stop) {
          changed = true;
          const exit = round2(t.stop);
          const pl = round2((exit - t.entry) * t.qty);
          const reason = t.trail ? 'trailing stop — profit locked' : 'stop hit';
          paperNotify(pl >= 0 ? '🛡️ Auto-sold — profit locked' : '⛔ Auto-sold — stop hit', `${t.symbol} @ ${exit} · ${pl >= 0 ? '+' : ''}Rs ${Math.round(pl)} (${reason})`);
          return { ...t, status: 'closed', exit, exitAt: Date.now(), exitReason: reason, pl, plNet: round2(netPL(t.entry, exit, t.qty, sideCost(t.entry * t.qty)).pl) };
        }
        // 2) FINAL target hit → auto-exit (full).
        const finalT = t.targets[t.targets.length - 1];
        if (finalT != null && px >= finalT) {
          changed = true;
          const exit = round2(finalT);
          const pl = round2((exit - t.entry) * t.qty);
          paperNotify('🎯 Auto-sold — final target hit', `${t.symbol} @ ${exit} · +Rs ${Math.round(pl)}`);
          return { ...t, status: 'closed', exit, exitAt: Date.now(), exitReason: 'final target hit', pl, plNet: round2(netPL(t.entry, exit, t.qty, sideCost(t.entry * t.qty)).pl) };
        }
        // 3) Intermediate targets → mark HIT + trail the stop up (lock profit).
        const hit = [...(t.hit || [])];
        let stop = t.stop; let trail = t.trail; let notify = null;
        t.targets.forEach((tp, i) => {
          if (i === t.targets.length - 1) return; // final handled above
          if (px >= tp && !hit.includes(i)) {
            hit.push(i);
            if (i === 0) { stop = Math.max(stop ?? t.entry, t.entry); trail = true; notify = `${t.symbol} ne Target 1 (${tp}) chhua — stop breakeven ${t.entry} pe le aaya. Ab chaho to becho, warna trail chalega.`; }
            else { const prev = t.targets[i - 1]; stop = Math.max(stop ?? prev, prev); notify = `${t.symbol} ne Target ${i + 1} (${tp}) chhua — stop ${prev} pe trail kiya.`; }
          }
        });
        if (hit.length !== (t.hit || []).length) {
          changed = true;
          if (notify) paperNotify('🎯 Target reached', notify);
          return { ...t, hit, stop, trail };
        }
        return t;
      });
      if (changed) persistShortTerm(next);
    };
    check();
    const id = setInterval(check, 30 * 1000);
    return () => clearInterval(id);
  }, [hasBridge, persistShortTerm]);

  // Open-position guard: desktop + sound alert the moment a held trade hits its
  // stop or target — from ANY tab, so you can act to protect capital / book.
  const tradeAlertedRef = useRef(new Map()); // trade id -> 'stop' | 'target'
  useEffect(() => {
    if (!rows.length || !journalRef.current.length) return;
    if (!getMarketStatus().open) return; // prices only move while open
    for (const t of journalRef.current) {
      if (t.status !== 'open') continue;
      const r = rows.find((x) => x.symbol === t.symbol);
      if (!r || r.current == null) continue;
      const fired = tradeAlertedRef.current.get(t.id);
      if (r.current <= t.stop && fired !== 'stop') {
        tradeAlertedRef.current.set(t.id, 'stop');
        if (settingsRef.current.desktopNotifications && hasBridge) window.psx.notify('⛔ Stop hit', `${t.symbol} hit your stop ${t.stop} (now ${r.current}). Consider exiting to protect capital.`);
        if (settingsRef.current.soundAlerts) playBeep();
      } else if (t.target != null && r.current >= t.target && fired !== 'target') {
        tradeAlertedRef.current.set(t.id, 'target');
        if (settingsRef.current.desktopNotifications && hasBridge) window.psx.notify('🎯 Target hit', `${t.symbol} reached your target ${t.target} (now ${r.current}). Consider booking profit.`);
        if (settingsRef.current.soundAlerts) playBeep();
      }
    }
  }, [rows]);

  // Portfolio holdings guard — the autonomous "protect my positions" watcher.
  // Every 2 min while the market is open, it checks each holding you added and
  // fires a desktop + sound alert BEFORE the loss grows: on the hard stop, when
  // it approaches the stop, when the stock TURNS to a downtrend (early sell to
  // limit loss), on a sharp intraday drop, and on heavy selling (distribution).
  // Deduped per symbol+reason so it warns once, not every tick.
  const holdingAlertedRef = useRef(new Map()); // `${symbol}:${type}` -> timestamp
  useEffect(() => {
    if (!hasBridge) return undefined;
    const r2 = (n) => Math.round(n * 100) / 100;
    const fireOnce = (sym, type, title, body, cooldownH) => {
      const key = `${sym}:${type}`;
      const last = holdingAlertedRef.current.get(key) || 0;
      if (Date.now() - last < (cooldownH || 6) * 3600 * 1000) return;
      holdingAlertedRef.current.set(key, Date.now());
      if (settingsRef.current.desktopNotifications) window.psx.notify(title, body);
      if (settingsRef.current.soundAlerts) playBeep();
    };
    const check = async () => {
      if (!getMarketStatus().open) return;
      for (const h of holdingsRef.current) {
        const r = rowsRef.current.find((x) => x.symbol === h.symbol);
        if (!r || r.current == null) continue;
        const price = r.current;
        const lots = h.lots ? h.lots : [{ qty: h.qty, price: h.avgCost }];
        const qty = lots.reduce((s, l) => s + l.qty, 0);
        const invested = lots.reduce((s, l) => s + l.qty * l.price, 0);
        const avgCost = qty > 0 ? invested / qty : 0;
        const plPct = avgCost ? ((price - avgCost) / avgCost) * 100 : 0;
        // eslint-disable-next-line no-await-in-loop
        const a = await getAnalysis(h.symbol).catch(() => null);
        const adv = holdingStrategy(a, avgCost, price);
        const stop = (h.stop != null && h.stop > 0) ? h.stop : adv.stop;
        const m = (a && a.metrics) || {};
        const pl = `${plPct >= 0 ? '+' : ''}${plPct.toFixed(1)}%`;

        // 1) Hard stop hit — strongest; skip the softer alerts this round.
        if (stop != null && price <= stop) {
          fireOnce(h.symbol, 'stop', '⛔ Stop hit — SELL', `${h.symbol} at ${r2(price)} hit your stop ${r2(stop)} (${pl}). Exit now to protect capital.`, 6);
          continue;
        }
        // 2) Turned to a downtrend — the early "sell to limit loss" call.
        if (adv.tone === 'sell') {
          fireOnce(h.symbol, 'downtrend', '🔻 Downtrend — reduce/exit', `${h.symbol} has turned to a downtrend (Stage-4/bearish) at ${r2(price)} (${pl}). Reduce or exit early to keep the loss small — don't hope-hold.`, 8);
        } else if (m.ema20 != null && price < m.ema20 && avgCost && price < avgCost) {
          // Short-term trend break while in loss — early warning to tighten up.
          fireOnce(h.symbol, 'emabreak', '⚠ Trend weakening', `${h.symbol} slipped below its short-term trend (EMA20 ${r2(m.ema20)}) and you're in loss (${pl}). Watch closely / tighten your stop.`, 10);
        }
        // 3) Falling fast today — protect before it breaks lower.
        if (r.changePct != null && r.changePct <= -4) {
          fireOnce(h.symbol, 'sharpdrop', '📉 Falling fast', `${h.symbol} is down ${r.changePct.toFixed(1)}% today (now ${r2(price)}). If it breaks support, exit early to keep the loss small.`, 4);
        }
        // 4) Heavy selling on the tape (distribution) in a position you hold.
        if (a && a.tape && a.tape.bias === 'sell') {
          fireOnce(h.symbol, 'distribution', '🔻 Big selling on the tape', `${h.symbol}: large sellers in control today (buy pressure ${a.tape.buyPct}%). Consider protecting your position (now ${r2(price)}).`, 6);
        }
      }
    };
    check();
    const id = setInterval(check, 2 * 60 * 1000);
    return () => clearInterval(id);
  }, [hasBridge, getAnalysis]);

  // ===== Paper-Trading auto-engine =====
  // A RISK-FREE proof: the app trades VIRTUAL money using its OWN buy signals
  // (the same self-vetted dip-turn signals, rights-issue/distribution excluded),
  // then exits automatically at the stop or the first target. This lets you see
  // whether the calls actually make money — nothing real is bought or sold.
  const PAPER_MAX_POS = 3;
  const PAPER_PE_MAX = 40;          // skip a stock priced richer than this P/E (TTM)
  // QUALITY-OVER-QUANTITY: the user wants fewer, higher-conviction trades
  // (2–4 good ones a day, not 10 churned). The agent takes at most ONE new
  // position per scan and caps NEW entries per day — only A+ confluence setups
  // clear the gate (see the entry block). Honesty: no system is ~80% accurate;
  // being selective is what lifts the win rate and stops the loss bleed.
  // Intraday smart-exit params (locks profit on a pullback from the session high):
  // Professional risk-reward: CUT LOSSES SHORT, LET WINNERS RUN. Losses are
  // capped tight (-1.0%); winners ride a trailing stop so the average win is
  // bigger than the average loss (the only way a strategy nets out positive).
  const ID_HARD_STOP = 0.010; // -1.0% hard stop — small, fixed loss
  const ID_ARM_GAIN = 1.2;    // trailing arms once +1.2% in profit
  const ID_TRAIL = 0.8;       // ...then exit if it falls 0.8% from its high (room to run)
  const ID_QUICK_TP = 4.0;    // only bank an immediate spike of +4%+ (otherwise let it ride)
  const ID_TIME_EXIT_MIN = 90;  // after ~1.5h, bank a DECENT profit (don't cut winners early)
  const ID_TIME_EXIT_GAIN = 1.0; // ...only if at least +1.0% up
  const paperBusyRef = useRef(false);
  const persistPaper = useCallback((p) => {
    setPaperState(p); paperRef.current = p;
    if (hasBridge) window.psx.setPaper(p);
  }, []);
  const startPaper = useCallback((capital, mode = 'swing') => {
    const cap = Number(capital) > 0 ? Number(capital) : 5000;
    persistPaper({ startCapital: cap, cash: cap, mode, positions: [], closed: [], startedAt: Date.now(), lastEntryScanAt: 0, priority: [] });
  }, [persistPaper]);
  const resetPaper = useCallback(() => persistPaper(null), [persistPaper]);
  // The user's own "check these FIRST" stocks for the paper agent.
  const setPaperPriority = useCallback((symbols) => {
    const p = paperRef.current; if (!p) return;
    const clean = Array.from(new Set((symbols || []).map((s) => String(s).toUpperCase().trim()).filter(Boolean)));
    persistPaper({ ...p, priority: clean });
  }, [persistPaper]);

  const paperNotify = (title, body) => {
    if (settingsRef.current.desktopNotifications && hasBridge) window.psx.notify(title, body);
    if (settingsRef.current.soundAlerts) playBeep();
  };

  const paperTick = useCallback(async () => {
    const p = paperRef.current;
    if (!p || paperBusyRef.current) return;
    paperBusyRef.current = true;
    try {
      const rows = rowsRef.current;
      const rowOf = (sym) => rows.find((x) => x.symbol === sym);
      const priceOf = (sym) => { const r = rowOf(sym); return r ? r.current : null; };
      const intraday = (p.mode || 'intraday') === 'intraday';
      const mkt = getMarketStatus();
      const marketOpen = mkt.open;
      let cash = p.cash;
      let changed = false;
      const closed = [...p.closed];
      const open = [];
      const sell = (pos, rawExit, reason) => {
        // REALISTIC fill + costs: sell slips DOWN, pay brokerage/fees + CGT on gain.
        const xFill = exitFill(rawExit);
        const { pl, proceeds } = netPL(pos.entry, xFill, pos.qty, pos.buyCost);
        const result = pl > 0.005 ? 'win' : pl < -0.005 ? 'loss' : 'flat'; // honest: 0 P/L is NOT a win
        cash += proceeds;
        closed.unshift({ ...pos, exit: xFill, exitAt: Date.now(), pl, result, exitReason: reason, net: true });
        changed = true;
        const tag = result === 'win' ? 'WIN 🎯' : result === 'loss' ? 'LOSS ⛔' : 'FLAT ➖';
        paperNotify(`📝 Paper ${tag}`, `${pos.symbol} sold @ ${xFill.toFixed(2)} · ${pl >= 0 ? '+' : ''}Rs ${Math.round(pl)} net (${reason})`);
      };

      // 1) EXITS
      for (const pos of p.positions) {
        const px = priceOf(pos.symbol);
        if (px == null) { open.push(pos); continue; }
        if (intraday) {
          // SMART same-day exit — the AI reads the live market to sell near the
          // top: it cuts on a tight hard stop, and once in profit it exits when
          // (a) big sellers step onto the TAPE (distribution), (b) momentum
          // STALLS at the high (no new high for a while — the "216 pe ruk gaya"
          // case), or (c) it pulls back from the session high. Flat by close.
          // Friday Jumma break (12:00–14:30, no trading): HOLD — don't force-close;
          // resume managing in the afternoon session. Only the REAL close flattens.
          if (mkt.state === 'Break') { open.push(pos); continue; }
          if (!marketOpen) { sell(pos, px, 'day-end'); continue; }
          const prevHigh = pos.high ?? pos.entry;
          const high = Math.max(prevHigh, px);
          const highAt = px > prevHigh ? Date.now() : (pos.highAt ?? pos.openedAt);
          const gainPct = ((px - pos.entry) / pos.entry) * 100;
          const drawFromHigh = high > 0 ? ((high - px) / high) * 100 : 0;
          const heldMin = (Date.now() - pos.openedAt) / 60000;
          if (pos.stop != null ? px <= pos.stop : px <= pos.entry * (1 - ID_HARD_STOP)) { sell(pos, px, 'hard stop'); continue; }
          // Fast profit-taking — don't get greedy: bank a clean +2% immediately.
          if (gainPct >= ID_QUICK_TP) { sell(pos, px, `quick profit (+${gainPct.toFixed(1)}%)`); continue; }
          // ~1 hour held and in decent profit → bank it before it fades.
          if (heldMin >= ID_TIME_EXIT_MIN && gainPct >= ID_TIME_EXIT_GAIN) { sell(pos, px, `time exit — ~${Math.round(heldMin)}min, +${gainPct.toFixed(1)}% locked`); continue; }
          if (gainPct >= 0.5) {
            // read the live tape for this holding (fresh ticks, held names only)
            let tapeSell = false;
            try {
              // eslint-disable-next-line no-await-in-loop
              const intr = await window.psx.getIntraday(pos.symbol);
              if (intr.ok && Array.isArray(intr.data) && intr.data.length) {
                const t = analyzeTape(intr.data);
                if (t && (t.bias === 'sell' || (t.buyPct != null && t.buyPct < 45))) tapeSell = true;
              }
            } catch (e) { /* tape optional */ }
            const stalled = Date.now() - highAt > 12 * 60 * 1000 && drawFromHigh >= 0.25; // topped out / flat
            if (tapeSell) { sell(pos, px, 'big sellers stepped in (tape)'); continue; }
            if (gainPct >= ID_ARM_GAIN && drawFromHigh >= ID_TRAIL) { sell(pos, px, 'profit locked — pulled back from high'); continue; }
            if (stalled) { sell(pos, px, 'momentum stalled at the high'); continue; }
          }
          open.push({ ...pos, high, highAt }); // still open; remember the high + when
        } else {
          // SHORT-TERM INVESTING exit — protect capital, let winners run.
          if (px <= pos.stop) { sell(pos, px, 'stop'); continue; }
          if (pos.target != null && px >= pos.target) { sell(pos, px, 'target'); continue; }
          // TREND-BREAK: if the up-trend that justified the buy has broken — the
          // stock turns to a confirmed down-trend (Stage 4) or closes below its
          // 50-day line — get out EARLY instead of riding it all the way to the
          // stop. getAnalysis is cached (5 min), so this is cheap on ≤3 holds.
          if (marketOpen) {
            let brk = null;
            try {
              // eslint-disable-next-line no-await-in-loop
              const a = await getAnalysis(pos.symbol).catch(() => null);
              if (a && a.ok) {
                if (a.stage?.stage === 4) brk = 'trend turned down (Stage 4) — exited to protect capital';
                else if (a.metrics?.ema50 != null && px < a.metrics.ema50 * 0.985) brk = 'lost the 50-day trend — exited early';
              }
            } catch (e) { /* analysis optional */ }
            if (brk) { sell(pos, px, brk); continue; }
          }
          open.push(pos);
        }
      }

      // 2) ENTRIES (throttled). Intraday only trades while the market is open.
      // REGIME GATE: don't open new longs when the market is broadly RED — "sab
      // girega", so a veteran doesn't fight a falling market. Uses live breadth.
      const upN = rows.filter((r) => !r.isDebt && r.changePct > 0).length;
      const downN = rows.filter((r) => !r.isDebt && r.changePct < 0).length;
      const redMarket = (upN + downN) > 0 && downN / (upN + downN) >= 0.58;
      // Daily discipline — learned from real data:
      //  • don't RE-ENTER a stock that was stopped out today (no revenge on WTL ×5)
      //  • STOP trading for the day after 4 losses or a −1.5% day (bad-day circuit breaker)
      const startToday = new Date(); startToday.setHours(0, 0, 0, 0);
      const todayClosed = (p.closed || []).filter((x) => x.exitAt >= startToday.getTime());
      const todayLosses = todayClosed.filter((x) => x.pl < 0).length;
      const todayRealized = todayClosed.reduce((s, x) => s + x.pl, 0);
      const stoppedToday = new Set(todayClosed.filter((x) => x.pl < 0).map((x) => x.symbol));
      // Bad-day circuit breaker — stop sooner (3 losses or a -1.5% day).
      const dailyStop = intraday && (todayLosses >= 3 || todayRealized <= -0.015 * p.startCapital);
      // AUTO-COACH: read the bot's OWN results and set how strict to be right now
      // (more confluence / fewer trades / blue-chips only / tighter entries when
      // form is poor; relaxes when it's winning). Self-correcting, bounded.
      const coach = coachProfile(p.closed, { now: Date.now() });
      // Fewer, better trades: cap NEW intraday entries per day (today's closed +
      // currently open are all same-day for intraday). Cap comes from the coach.
      const entriesToday = intraday ? (todayClosed.length + open.length) : 0;
      const hitDailyEntryCap = intraday && entriesToday >= coach.maxEntriesPerDay;
      let lastScan = p.lastEntryScanAt || 0;
      const scanGap = intraday ? 3 * 60 * 1000 : 3 * 60 * 1000; // intraday: 3-min gap (was 2) — less churn
      // Don't open NEW intraday positions in the last 45 min of the session —
      // they'd just get force-closed flat at the bell (the "4 baje open kiya" case).
      const tooLateIntraday = intraday && mkt.minsToClose != null && mkt.minsToClose < 45;
      const canEnter = open.length < PAPER_MAX_POS && Date.now() - lastScan > scanGap && (!intraday || marketOpen) && !redMarket && !tooLateIntraday && !dailyStop && !hitDailyEntryCap;
      if (canEnter) {
        lastScan = Date.now();
        const held = new Set(open.map((x) => x.symbol));
        const notBlocked = (r) => r && !r.isDebt && r.current != null && !held.has(r.symbol) && !stoppedToday.has(r.symbol);

        // Evaluate a list of rows through the SAME gate; returns qualifying picks.
        // `isPriority` only tags the reason + relaxes the structural pre-filter
        // (the A+ quality gate is identical either way).
        const collectPicks = async (candRows, isPriority) => {
          const out = [];
          for (const r of candRows) {
            // eslint-disable-next-line no-await-in-loop
            const a = await getAnalysis(r.symbol).catch(() => null);
            if (!a || !a.ok) continue;
            // eslint-disable-next-line no-await-in-loop
            const warnings = await realWorldWarnings(r.symbol, a);
            if (warnings.some((w) => w.severity === 'high')) continue;

            // --- FUNDAMENTALS GATE — don't buy the expensive / loss-making ---
            // Real P/E from the PSX company page (cached 6h). We ONLY reject on a
            // P/E that is actually PRESENT and bad: ≤ 0 (loss-making) or very rich
            // (> PAPER_PE_MAX). A NULL P/E is NOT punished — PSX legitimately omits
            // it for some solid blue-chips (e.g. ENGRO), so rejecting null would
            // wrongly skip good names. Honest: absence of data ≠ bad data.
            let pe = null;
            if (hasBridge && window.psx.getFundamentals) {
              try {
                // eslint-disable-next-line no-await-in-loop
                const fr = await window.psx.getFundamentals(r.symbol);
                const fd = (fr && fr.data ? fr.data : fr) || {};
                if (fd.ok) pe = fd.pe;
              } catch (e) { /* fundamentals optional */ }
            }
            if (pe != null && (pe <= 0 || pe > PAPER_PE_MAX)) continue;
            const peTag = pe != null && pe > 0 && pe <= PAPER_PE_MAX ? `P/E ${pe.toFixed(1)}` : null;

            if (intraday) {
              // --- A+ CONFLUENCE GATE — fewer, higher-quality trades ---
              // MANDATORY: a confirmed Stage-2 up-trend, holding at/above value
              // (VWAP), not being distributed on the tape, NOT an overbought top.
              if (a.stage?.stage !== 2) continue;
              if (a.tape && a.tape.bias === 'sell') continue;
              const vwap = a.metrics?.vwap;
              const aboveValue = vwap != null ? (r.current >= vwap * 0.998) : (r.open != null ? r.current >= r.open : true);
              if (!aboveValue) continue;
              // DON'T CHASE — skip if price is already stretched ABOVE value (VWAP).
              // Buying >0.5% above VWAP = buying the top of the intraday move and
              // handing the stop too much room. Real data (SPEL +2.7% / LIVEN ~1.8%
              // above VWAP both hard-stopped) showed these are the losers. Enter
              // NEAR value, where the VWAP-based stop is tight and risk is small.
              if (vwap != null && r.current > vwap * coach.chaseCap) continue;
              const rsi = a.metrics?.rsi;
              if (rsi != null && rsi >= 75) continue;
              const buyPct = a.tape?.buyPct;
              if (buyPct != null && buyPct < 50) continue;
              // CONFLUENCE: ≥ 2 independent confirmations beyond up-trend + value.
              const outperforming = /Outperforming/.test(a.relativeStrength?.label || '');
              const checks = {
                leader: outperforming,
                strongBull: a.bullishProbability != null && a.bullishProbability >= 60,
                conviction: (a.conviction ?? 0) >= 62,
                bigBuyers: buyPct != null && buyPct >= 55,
                healthyRsi: rsi != null && rsi >= 50 && rsi <= 70,
                macdUp: a.metrics?.macd != null && a.metrics?.macdSignal != null && a.metrics.macd > a.metrics.macdSignal,
              };
              const confs = Object.values(checks).filter(Boolean).length;
              if (confs < coach.minConfs) continue;
              const turnover = r.volume * r.current;
              // Priority stocks get a scoring boost so a qualifying one always wins.
              const leaderScore = turnover * (1 + confs * 0.25 + Math.max(0, (a.bullishProbability || 50) - 50) / 100) * (isPriority ? 100 : 1);
              const tagList = [
                'Stage-2 up-trend',
                outperforming ? 'beats KSE-100' : null,
                checks.strongBull ? `${a.bullishProbability}% bull` : null,
                checks.bigBuyers ? `tape ${buyPct}% buy` : null,
                checks.macdUp ? 'MACD up' : null,
                peTag,
              ].filter(Boolean).join(' · ');
              out.push({ r, a, score: leaderScore, isPriority, reason: `${isPriority ? '⭐ My stock · ' : ''}A+ setup (${confs + 2} confirmations) · ${tagList} · near value${vwap != null ? ` (VWAP ${Math.round(vwap * 100) / 100})` : ''} · +${r.changePct.toFixed(1)}% today` });
            } else {
              // --- SHORT-TERM INVESTING GATE — hold days-to-weeks, quality first ---
              //  • must have a valid trade plan (bearish / Stage-4 get none)
              //  • NEVER buy a confirmed down-trend (no catching a falling knife)
              //  • enter EITHER on a fresh dip-turn OR on a confirmed Stage-2
              //    up-trend that is NOT overbought / blown-off (buy strength, not
              //    the top). A pure dip-turn fires only a few days a year, so the
              //    Stage-2 path is what actually lets the bot work on uptrends.
              //  • real conviction, and reward:risk that STILL clears ~1.2:1 AFTER
              //    costs + CGT (multi-day targets are big enough to beat fees).
              if (!a.levels) continue;
              if (a.stage?.stage === 4) continue;
              const m = a.metrics || {};
              const sig = buyTurnSignal(a);
              // A confirmed Stage-2 up-trend, holding its 50-day line, not
              // overbought, near value, and NOT crashing today. We deliberately do
              // NOT require MACD-up here: a healthy pullback within an uptrend
              // usually has MACD rolling down — demanding it up contradicts
              // "buy the dip" and (verified on live data) blocks nearly everything.
              const uptrendEntry = a.stage?.stage === 2
                && m.ema50 != null && a.price > m.ema50                               // trend intact
                && (m.rsi == null || m.rsi < 70)                                     // not overbought
                && (m.todayChangePct == null || (m.todayChangePct >= -3 && m.todayChangePct <= 4)) // not crashing / not blown-off today
                && (m.ema20 == null || a.price <= m.ema20 * 1.08);                   // within ~8% of value — don't chase
              if (!sig.ok && !uptrendEntry) continue;
              if ((a.conviction ?? 0) < 55) continue;
              const buy = Array.isArray(a.levels.buyZone) ? (a.levels.buyZone[0] + a.levels.buyZone[1]) / 2 : r.current;
              const tgt = a.levels.targets?.[0]?.price;
              const nrr = (tgt != null) ? netRiskReward({ buy, stop: a.levels.stopLoss, target: tgt }) : null;
              if (!nrr || nrr.netRR < 1.2) continue;
              const why = sig.ok ? (sig.reasons[0] || 'dip-turn buy') : 'Stage-2 up-trend · near value, not overbought';
              const tags = [
                a.stage?.stage === 2 ? 'Stage-2 up-trend' : null,
                `net R:R ${nrr.netRR.toFixed(1)}:1`,
                peTag,
              ].filter(Boolean).join(' · ');
              out.push({ r, a, score: (a.conviction + nrr.netRR * 10) * (isPriority ? 100 : 1), isPriority, reason: `${isPriority ? '⭐ My stock · ' : ''}${why}${tags ? ` · ${tags}` : ''}` });
            }
          }
          return out;
        };

        // Broad-market candidate pool (outside stocks).
        // TIER GATE — the paper bot now trades BLUE-CHIP + MID only (Tier 1–2).
        // Penny / speculative (Tier 3: WTL, MDTL, CLVL …) are banned: real data
        // showed they caused ~85% of the hard-stop losses. Keep the junk out.
        const tradeableTier = (r) => { const t = classifyTier(r); return t && (coach.tier1Only ? t.tier === 1 : t.tier <= 2); };
        const broadCands = intraday
          // DIP ENTRY (not chasing the high): a green-on-day leader that pulled
          // back from its high and is turning up off the low — buy near value.
          // Price ≥ Rs 10, real turnover, not stopped out today, Tier 1–2 only.
          ? [...rows].filter((r) => notBlocked(r) && tradeableTier(r) && r.current >= 10
              && r.changePct != null && r.changePct >= 0.2 && r.changePct <= 1.8
              && r.high != null && r.low != null && r.current <= r.high * 0.99
              && r.current >= r.low * 1.003
              && (r.volume || 0) >= 100000 && (r.volume * r.current) >= 10000000)
            .sort((a, b) => (b.volume * b.current) - (a.volume * a.current)).slice(0, 20)
          : [...rows].filter((r) => notBlocked(r) && tradeableTier(r) && r.current > 0 && (r.volume || 0) >= 50000)
            .sort((a, b) => (b.volume || 0) - (a.volume || 0)).slice(0, 30);

        // PRIORITY FIRST: look at the user's OWN stocks (lighter structural
        // filter, same A+ quality gate). Only if NONE qualify, go to the market.
        const priorityList = (p.priority || []).map((s) => String(s).toUpperCase());
        let picks = [];
        if (priorityList.length) {
          const prRows = priorityList.map((s) => rows.find((r) => r.symbol === s))
            .filter((r) => notBlocked(r) && (!intraday || r.current >= 10));
          picks = await collectPicks(prRows, true);
        }
        if (!picks.length) picks = await collectPicks(broadCands, false);
        picks.sort((x, y) => y.score - x.score);
        const equity = cash + open.reduce((s, x) => s + (priceOf(x.symbol) || x.entry) * x.qty, 0);
        // Intraday: take only the SINGLE best A+ setup per scan (no piling into
        // several correlated names at once). Swing can fill remaining slots.
        const toOpen = intraday ? picks.slice(0, 1) : picks;
        for (const pick of toOpen) {
          if (open.length >= PAPER_MAX_POS) break;
          const rawPrice = pick.r.current;
          const eFill = entryFill(rawPrice); // actual buy fill — slips UP a touch
          // STOP FIRST (risk sizing needs it). Intraday stop at STRUCTURE (just
          // below VWAP), risk capped ~1.5%; swing uses the engine's level.
          let stop;
          if (intraday) {
            const vwap = pick.a.metrics?.vwap;
            const vwapStop = (vwap != null && vwap < rawPrice) ? vwap * 0.997 : null;
            const riskCap = rawPrice * (1 - 0.015);
            stop = Math.round((vwapStop != null ? Math.max(vwapStop, riskCap) : rawPrice * (1 - ID_HARD_STOP)) * 100) / 100;
          } else stop = pick.a.levels.stopLoss;
          // RISK-BASED SIZE — risk exactly 1% of equity per trade:
          //   shares = (1% of equity) ÷ (entry − stop). No more flat 40%/trade.
          const riskPerShare = eFill - stop;
          if (!(riskPerShare > 0)) continue;              // invalid stop → skip
          let qty = Math.floor((equity * RISK_PER_TRADE) / riskPerShare);
          qty = Math.min(qty, Math.floor((equity * MAX_POS_FRACTION) / eFill)); // exposure cap
          qty = Math.min(qty, Math.floor(cash / (eFill * 1.002)));              // afford fill + buy costs
          if (qty <= 0) continue;
          const buyValue = eFill * qty;
          const buyCost = sideCost(buyValue);
          if (buyValue + buyCost > cash) continue;
          cash -= (buyValue + buyCost);
          const target = intraday ? null : (pick.a.levels.targets?.[0]?.price ?? null);
          open.push({ id: `${pick.r.symbol}-${Date.now()}`, symbol: pick.r.symbol, name: pick.r.name, qty, entry: eFill, buyCost, high: eFill, stop, target, openedAt: Date.now(), reason: pick.reason });
          changed = true;
          paperNotify('📝 Paper BUY', `${pick.r.symbol} ×${qty} @ ${eFill.toFixed(2)}${intraday ? ' (1% risk sized)' : ` (stop ${stop}, target ${target ?? '—'})`}`);
        }
      }
      if (changed || lastScan !== (p.lastEntryScanAt || 0)) {
        persistPaper({ ...p, cash, positions: open, closed: closed.slice(0, 500), lastEntryScanAt: lastScan });
      }
    } finally {
      paperBusyRef.current = false;
    }
  }, [getAnalysis, realWorldWarnings, persistPaper]);

  // Run the paper engine every minute while it is active.
  useEffect(() => {
    if (!hasBridge || !paper) return undefined;
    paperTick();
    const id = setInterval(paperTick, 30 * 1000); // ~real-time: check exits every 30s
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasBridge, !!paper, paperTick]);

  // --- Announcements (official PSX filings — factual only) ---
  const getAnnouncements = useCallback(async (opts) => {
    if (!hasBridge) return { ok: false, error: 'Desktop backend required.' };
    return window.psx.getAnnouncements(opts);
  }, []);
  const getPayouts = useCallback(async (sym) => {
    if (!hasBridge) return { ok: false };
    return window.psx.getPayouts(sym);
  }, []);

  // --- Community Buzz: Investify discussion (primary) + TradingView ideas ---
  // View-only aggregation of OTHER PEOPLE'S opinions. Cached 10 min per symbol.
  const buzzCache = useRef(new Map());
  const getBuzz = useCallback(async (sym) => {
    if (!hasBridge) return { ok: false, error: 'Buzz is only available in the desktop app.' };
    const key = String(sym || '').toUpperCase();
    const hit = buzzCache.current.get(key);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.res;

    const unwrap = (r) => (r && r.data ? r.data : r) || {};
    const [inv, tv] = await Promise.all([
      window.psx.getInvestifyPosts ? window.psx.getInvestifyPosts(key).then(unwrap).catch((e) => ({ error: e?.message })) : Promise.resolve({}),
      window.psx.getTradingViewIdeas ? window.psx.getTradingViewIdeas(key).then(unwrap).catch((e) => ({ error: e?.message })) : Promise.resolve({}),
    ]);
    const res = {
      ok: true,
      symbol: key,
      investify: { posts: inv.posts || [], sourceUrl: inv.sourceUrl, error: inv.error || null },
      tradingview: { ideas: tv.ideas || [], sourceUrl: tv.sourceUrl, error: tv.error || null },
    };
    buzzCache.current.set(key, { at: Date.now(), res });
    return res;
  }, []);

  // Company fundamentals (P/E, market cap, free float, 52w range) from the PSX
  // company page. The main-process service already caches 6h; this is a thin
  // renderer wrapper. Returns { ok, pe, marketCap, ... } or { ok:false }.
  const fundCache = useRef(new Map());
  const getFundamentals = useCallback(async (sym) => {
    const key = String(sym || '').toUpperCase();
    if (!hasBridge || !window.psx.getFundamentals) return { ok: false, error: 'Fundamentals only available in the desktop app.' };
    const hit = fundCache.current.get(key);
    if (hit && Date.now() - hit.at < 6 * 60 * 60 * 1000) return hit.res;
    try {
      const r = await window.psx.getFundamentals(key);
      const res = (r && r.data ? r.data : r) || { ok: false };
      fundCache.current.set(key, { at: Date.now(), res });
      return res;
    } catch (e) {
      return { ok: false, error: e?.message || 'Data unavailable from source.' };
    }
  }, []);

  // --- Upcoming Dividends: scan liquid + watchlist payouts, compute eligibility ---
  const [dividends, setDividends] = useState({ list: [], scanning: false, progress: 0, scannedAt: null });
  const dividendScanningRef = useRef(false);

  const runDividendScan = useCallback(async () => {
    if (dividendScanningRef.current) return;
    dividendScanningRef.current = true;
    setDividends((o) => ({ ...o, scanning: true, progress: 0, list: [] }));
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const parseDMY = (s) => { const m = /(\d{2})\/(\d{2})\/(\d{4})/.exec(s || ''); return m ? new Date(+m[3], +m[2] - 1, +m[1]) : null; };
    const workdaysBefore = (d, n) => { const x = new Date(d); let c = 0; while (c < n) { x.setDate(x.getDate() - 1); const wd = x.getDay(); if (wd !== 0 && wd !== 6) c++; } return x; };

    const wl = watchlistRef.current;
    const liquid = rowsRef.current.filter((r) => !r.isDebt && r.current != null && (r.volume || 0) >= 50000)
      .sort((a, b) => (b.volume || 0) - (a.volume || 0)).slice(0, 90).map((r) => r.symbol);
    const syms = Array.from(new Set([...wl, ...liquid]));
    const found = [];
    for (let i = 0; i < syms.length; i++) {
      // eslint-disable-next-line no-await-in-loop
      const res = await getPayouts(syms[i]).catch(() => null);
      setDividends((o) => ({ ...o, progress: Math.round(((i + 1) / syms.length) * 100) }));
      if (!res || !res.ok || !res.data.items.length) continue;
      for (const e of res.data.items) {
        if (!/\(D\)/i.test(e.details)) continue; // cash dividend only
        const bc = parseDMY(e.bookClosure); if (!bc) continue;
        const diffDays = (bc - today) / 86400000;
        if (diffDays < -3 || diffDays > 60) continue; // near/upcoming only
        const lastBuy = workdaysBefore(bc, 3);
        const row = rowsRef.current.find((r) => r.symbol === syms[i]) || {};
        found.push({
          symbol: syms[i], name: row.name, price: row.current,
          details: e.details.replace(/\s+/g, ' '), bookClosure: e.bookClosure.replace(/\s+/g, ' '),
          lastBuyMs: lastBuy.getTime(), eligible: today <= lastBuy, inWatch: wl.includes(syms[i]),
        });
        break;
      }
      setDividends((o) => ({ ...o, list: [...found].sort((a, b) => a.lastBuyMs - b.lastBuyMs) }));
    }
    setDividends((o) => ({ ...o, list: found.sort((a, b) => a.lastBuyMs - b.lastBuyMs), scanning: false, scannedAt: Date.now() }));
    dividendScanningRef.current = false;
  }, [getPayouts]);

  const value = {
    rows, equityRows, fetchedAt, error, loading, hasBridge,
    watchlist, toggleWatch, settings, updateSettings,
    alerts, addAlert, removeAlert, rearmAlert,
    getAnalysis, getAnnouncements, getPayouts, getFundamentals, getBuzz, getRegime, getIndexQuote, getKse100Return, refresh,
    dividends, runDividendScan,
    opportunities, runOpportunityScan,
    uptrend, runUptrendScan,
    pickBoard, runPickBoard,
    radar, radarLog, radarMode, setRadarMode,
    nextDay, runNextDayScan,
    planner, runPlannerScan,
    buySignals, runBuySignalScan,
    journal, addTrade, closeTrade, deleteTrade,
    holdings, addHolding, removeLot, removeHolding, setHoldingStop,
    paper, startPaper, resetPaper, setPaperPriority,
    shortTerm, addShortTermTrade, sellShortTermTrade, setShortTermStop, removeShortTermTrade,
  };

  return <MarketContext.Provider value={value}>{children}</MarketContext.Provider>;
}
