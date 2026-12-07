import React, { useEffect } from 'react';
import { useMarket } from '../store/MarketContext.jsx';
import { Empty } from './common.jsx';
import { TradeLevels } from './Opportunities.jsx';
import { fmtPct, fmtPrice, changeClass } from '../utils/format.js';

/**
 * Uptrend Alerts — a focused panel that answers one question: which shares are
 * ENTERING an uptrend (turning up near value) vs already IN one (Stage 2 markup),
 * each with its target and stop. The app scans the top liquid stocks, vets each
 * (rights-issue / distribution stocks are excluded), and — when a NEW confirmed
 * uptrend appears — fires a desktop notification so you're told without opening
 * this tab. Probability-based, never a guarantee.
 */
export default function UptrendAlerts({ onSelect }) {
  const { uptrend, runUptrendScan, equityRows } = useMarket();
  const { starting, confirmed, scanning, progress, scannedAt } = uptrend;

  // Auto-run once when the tab opens and nothing has been scanned yet.
  useEffect(() => {
    if (!scannedAt && !scanning && equityRows.length) runUptrendScan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [equityRows.length]);

  const scannedTime = scannedAt ? new Date(scannedAt).toLocaleString('en-PK', { hour12: true }) : null;
  const total = starting.length + confirmed.length;

  return (
    <div className="opps">
      <div className="opps__head">
        <div>
          <h2 className="opps__title">🚀 Uptrend Alerts — who's turning up, who's already running</h2>
          <p className="opps__sub">The app scans the top liquid shares and splits them into <b>entering an uptrend</b> (fresh turn near value) and <b>already in an uptrend</b> (Stage 2 markup) — each with a target and stop. You also get a desktop alert when a new uptrend confirms. Decision support, not a guarantee.</p>
        </div>
        <button className="btn-primary" onClick={runUptrendScan} disabled={scanning || !equityRows.length}>
          {scanning ? `Scanning… ${progress}%` : scannedAt ? '↻ Refresh' : 'Scan uptrends (top 60 liquid)'}
        </button>
      </div>

      {(scannedTime || scanning) && (
        <div className="opps__stamp">
          {scanning ? `Scanning the market… ${progress}%` : `As of ${scannedTime} · ${total} in/near an uptrend · press Refresh to re-run`}
        </div>
      )}
      {scanning && <div className="progress"><div className="progress__fill" style={{ width: `${progress}%` }} /></div>}

      {!total && !scanning && (
        <Empty>{scannedAt ? 'No shares are entering or in a clean uptrend right now — the market is not offering an uptrend setup that meets the rules. Standing aside is a valid decision.' : 'Click “Scan uptrends” to check the market. Results stay saved when you switch tabs.'}</Empty>
      )}

      {confirmed.length > 0 && (
        <section>
          <h3 className="opps__group">🚀 In an uptrend now — Stage 2 markup ({confirmed.length})</h3>
          <div className="opp-grid">{confirmed.map((x) => <UpCard key={x.symbol} item={x} onSelect={onSelect} />)}</div>
        </section>
      )}
      {starting.length > 0 && (
        <section>
          <h3 className="opps__group">🌱 Entering an uptrend — turning up near value ({starting.length})</h3>
          <div className="opp-grid">{starting.map((x) => <UpCard key={x.symbol} item={x} onSelect={onSelect} />)}</div>
        </section>
      )}

      <div className="sizer__note">An “uptrend” here means the trend and momentum are up — it is not a promise the price keeps rising. Always act inside the buy range with the stop shown; a stop protects capital when a turn fails.</div>
    </div>
  );
}

function UpCard({ item, onSelect }) {
  const { symbol, name, changePct, price, state, levels, stageLabel, rs } = item;
  const starting = state.phase === 'starting';
  return (
    <div className={`opp-card up-card up-card--${state.phase}`} onClick={() => onSelect(symbol)}>
      <div className="opp-card__top">
        <div className="opp-card__sym">
          <b>{symbol}</b>
          <span className="muted ellipsis">{name || ''}</span>
        </div>
        <div className="opp-score" title="Conviction (0–100)">{Math.round(state.score)}</div>
      </div>

      <div className="opp-card__meta">
        <span className={`up-badge up-badge--${state.phase}`}>{starting ? '🌱 Turning up' : '🚀 In uptrend'}</span>
        <span className={`chg chg--${changeClass(changePct)}`}>{fmtPct(changePct)}</span>
      </div>

      <div className="opp-chips">
        <span className="opp-chip">{stageLabel || 'Stage —'}</span>
        {rs && <span className="opp-chip">{rs}</span>}
        {price != null && <span className="opp-chip">Now {fmtPrice(price)}</span>}
      </div>

      <div className="opp-card__headline">{state.note}</div>

      {levels
        ? <TradeLevels levels={levels} actionable={!starting} />
        : <div className="up-nolevels">No long-trade levels available from the data for this stock yet — open it for the full read.</div>}

      <div className="opp-action">{starting
        ? 'Early turn — confirm it holds, then enter inside the buy range with the stop shown.'
        : 'Uptrend confirmed — buy pullbacks inside the range, never chase; keep the stop.'}</div>
    </div>
  );
}
