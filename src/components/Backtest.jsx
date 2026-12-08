import React, { useMemo, useState } from 'react';
import { useMarket } from '../store/MarketContext.jsx';
import { backtest, aggregate } from '../lib/backtest.js';
import { Empty, Spinner } from './common.jsx';

/**
 * Backtest — honestly measure whether the trend/momentum buy rule had an edge
 * on a stock's real history (no look-ahead). Run one symbol or your whole
 * watchlist (aggregated). Results are indicative, not a promise of the future.
 */
export default function Backtest() {
  const { equityRows, watchlist } = useMarket();
  const [symbol, setSymbol] = useState('');
  const [horizon, setHorizon] = useState('10');
  const [result, setResult] = useState(null);
  const [scope, setScope] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [bench, setBench] = useState(null); // KSE-100 buy-and-hold over window
  const [msg, setMsg] = useState('');

  const knownSymbols = useMemo(() => equityRows.map((r) => r.symbol), [equityRows]);
  const hz = Math.max(3, Math.min(30, Number(horizon) || 10));

  const runOne = async () => {
    const sym = symbol.trim().toUpperCase();
    if (!knownSymbols.includes(sym)) { setMsg('Unknown symbol.'); return; }
    setBusy(true); setMsg(''); setResult(null);
    const res = await window.psx.getEod(sym);
    setBusy(false);
    if (!res.ok) { setMsg('Data unavailable from source.'); return; }
    const closes = res.data.map((d) => d.close).filter((v) => v != null);
    const r = backtest(closes, { horizon: hz });
    setScope(`${sym} · ${closes.length} daily bars`);
    setResult(r);
  };

  // KSE-100 buy-and-hold return over its full EOD window — the benchmark.
  const loadBenchmark = async () => {
    try {
      const res = await window.psx.getEod('KSE100');
      const s = (res && res.data ? res.data : res) || [];
      const closes = s.map((d) => d.close).filter((v) => v != null);
      if (closes.length > 1) setBench({ retPct: ((closes[closes.length - 1] - closes[0]) / closes[0]) * 100, bars: closes.length });
    } catch (e) { /* benchmark optional */ }
  };

  const runBasket = async (syms, label) => {
    if (!syms.length) { setMsg('No symbols to test.'); return; }
    setBusy(true); setMsg(''); setResult(null); setBench(null); setProgress(0);
    const results = [];
    for (let i = 0; i < syms.length; i++) {
      // eslint-disable-next-line no-await-in-loop
      const res = await window.psx.getEod(syms[i]);
      if (res.ok) {
        const closes = res.data.map((d) => d.close).filter((v) => v != null);
        results.push(backtest(closes, { horizon: hz }));
      }
      setProgress(Math.round(((i + 1) / syms.length) * 100));
    }
    await loadBenchmark();
    setBusy(false);
    setScope(`${label} · ${syms.length} symbols`);
    setResult(aggregate(results));
  };

  const runWatchlist = () => {
    if (!watchlist.length) { setMsg('Your watchlist is empty — add stocks first.'); return; }
    runBasket(watchlist, 'Watchlist');
  };

  // Portfolio backtest across the most liquid stocks (the reviewer's ask).
  const runPortfolio = () => {
    const top = [...equityRows]
      .filter((r) => !r.isDebt && r.current != null && (r.volume || 0) > 0)
      .sort((a, b) => (b.volume || 0) * b.current - (a.volume || 0) * a.current)
      .slice(0, 40)
      .map((r) => r.symbol);
    runBasket(top, 'Top-40 liquid (portfolio)');
  };

  return (
    <div className="opps">
      <div className="opps__head">
        <div>
          <h2 className="opps__title">🔬 Strategy Backtest — did the signal have an edge?</h2>
          <p className="opps__sub">Tests the trend/momentum buy rule (Stage 2 + EMA20&gt;EMA50 + RSI/MACD) on real history with a mechanical 2:1 exit, using only past data at each point (no look-ahead). Indicative, not a promise — see the assumptions below.</p>
        </div>
      </div>

      <div className="card">
        <div className="bt-form">
          <input list="bt-syms" value={symbol} onChange={(e) => setSymbol(e.target.value)} placeholder="Symbol e.g. OGDC" />
          <datalist id="bt-syms">{knownSymbols.slice(0, 600).map((s) => <option key={s} value={s} />)}</datalist>
          <label className="bt-hz">Hold up to <input type="number" value={horizon} onChange={(e) => setHorizon(e.target.value)} /> days</label>
          <button className="btn-primary" onClick={runOne} disabled={busy}>Backtest symbol</button>
          <button className="btn-primary" onClick={runPortfolio} disabled={busy}>🧪 Backtest top-40 liquid (portfolio)</button>
          <button className="link-btn" onClick={runWatchlist} disabled={busy}>My watchlist ({watchlist.length})</button>
        </div>
        {msg && <div className="sizer__msg" style={{ padding: '0 16px 12px' }}>{msg}</div>}
      </div>

      {busy && <><Spinner label={`Running backtest on real history… ${progress}%`} />{progress > 0 && <div className="progress"><div className="progress__fill" style={{ width: `${progress}%` }} /></div>}</>}

      {result && !busy && (
        <div className="card">
          <div className="card__head"><span>Result — {scope}</span></div>
          {result.error && <Empty>{result.error}</Empty>}
          {!result.error && result.trades === 0 && <Empty>No signals triggered in the available history for this scope.</Empty>}
          {!result.error && result.trades > 0 && (
            <div className="bt-result">
              <div className="jr-stats">
                <div className="stat-card"><div className="stat-card__label">Signals / trades</div><div className="stat-card__value">{result.trades}</div><div className="stat-card__sub">{result.wins}W / {result.losses}L</div></div>
                <div className={`stat-card ${result.winRate >= 50 ? 'stat-card--pos' : ''}`}><div className="stat-card__label">Win rate</div><div className="stat-card__value">{result.winRate.toFixed(0)}%</div></div>
                <div className={`stat-card ${result.profitFactor >= 1 ? 'stat-card--pos' : 'stat-card--neg'}`}><div className="stat-card__label">Profit factor</div><div className="stat-card__value">{result.profitFactor === Infinity ? '∞' : result.profitFactor.toFixed(2)}</div></div>
                <div className={`stat-card ${result.avgR >= 0 ? 'stat-card--pos' : 'stat-card--neg'}`}><div className="stat-card__label">Avg result / trade</div><div className="stat-card__value">{result.avgR >= 0 ? '+' : ''}{result.avgR.toFixed(2)}R</div>{result.totalR != null && <div className="stat-card__sub">total {result.totalR >= 0 ? '+' : ''}{result.totalR.toFixed(1)}R</div>}</div>
              </div>
              {result.netTotalR != null && (
                <>
                  <div className="card__head" style={{ padding: '6px 0 2px' }}><span>After real costs (slippage + brokerage/fees + CGT)</span></div>
                  <div className="jr-stats">
                    <div className={`stat-card ${result.netProfitFactor >= 1 ? 'stat-card--pos' : 'stat-card--neg'}`}><div className="stat-card__label">Net profit factor</div><div className="stat-card__value">{result.netProfitFactor === Infinity ? '∞' : result.netProfitFactor.toFixed(2)}</div><div className="stat-card__sub">after costs</div></div>
                    <div className={`stat-card ${result.netAvgR >= 0 ? 'stat-card--pos' : 'stat-card--neg'}`}><div className="stat-card__label">Net avg / trade</div><div className="stat-card__value">{result.netAvgR >= 0 ? '+' : ''}{result.netAvgR.toFixed(2)}R</div><div className="stat-card__sub">= {result.netAvgR >= 0 ? '+' : ''}{result.netAvgR.toFixed(2)}% at 1% risk</div></div>
                    {result.symbols && <div className={`stat-card ${(result.netTotalR / result.symbols) >= 0 ? 'stat-card--pos' : 'stat-card--neg'}`}><div className="stat-card__label">Net per stock</div><div className="stat-card__value">{(result.netTotalR / result.symbols) >= 0 ? '+' : ''}{(result.netTotalR / result.symbols).toFixed(1)}%</div><div className="stat-card__sub">avg over the window</div></div>}
                    {bench && <div className={`stat-card ${bench.retPct >= 0 ? 'stat-card--pos' : 'stat-card--neg'}`}><div className="stat-card__label">KSE-100 (buy & hold)</div><div className="stat-card__value">{bench.retPct >= 0 ? '+' : ''}{bench.retPct.toFixed(1)}%</div><div className="stat-card__sub">~{bench.bars} bars</div></div>}
                  </div>
                </>
              )}
              <div className="bt-read">
                {result.netProfitFactor >= 1.3 && result.netWinRate >= 42
                  ? '✅ Even AFTER real costs the rule kept a positive edge (net profit factor > 1.3). Encouraging — still no guarantee it repeats.'
                  : result.netProfitFactor >= 1
                    ? '🟡 Positive gross, but costs eat most of it — marginal after fees. Treat with caution.'
                    : '🔴 After real costs this rule LOST money on this history. Honest answer: do not trust it for this scope yet.'}
                {bench && result.symbols && (
                  <div style={{ marginTop: 6 }} className="muted">
                    Context: over the same window a passive <b>KSE-100 buy &amp; hold returned {bench.retPct >= 0 ? '+' : ''}{bench.retPct.toFixed(0)}%</b> (full capital). The strategy only risks 1%/trade, so compare the <b>edge</b> (net profit factor above) rather than the raw %. The honest bar: a rule worth trading must have net profit factor &gt; 1 AND justify its effort over simply holding the index.
                  </div>
                )}
              </div>
            </div>
          )}
          <div className="sizer__note">
            Assumptions: entry at the signal day's close; stop −1R, target +2R with R = {result.stopFrac ? (result.stopFrac * 100).toFixed(1) + '%' : '~volatility'} of price; exits checked on the daily CLOSE (real intraday hits not modelled — so GROSS results are approximate/optimistic). The “after costs” figures subtract ~0.7% round-trip friction (brokerage+fees+slippage) and 15% CGT on gains, with each trade risking 1% of capital (so 1R = 1%). Non-overlapping trades; no dividends. Past performance does not predict the future — but a rule that loses after costs here should not be trusted with real money.
          </div>
        </div>
      )}
    </div>
  );
}
