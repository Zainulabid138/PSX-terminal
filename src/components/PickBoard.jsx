import React, { useEffect } from 'react';
import { useMarket } from '../store/MarketContext.jsx';
import { Empty } from './common.jsx';
import { TradeLevels } from './Opportunities.jsx';
import { TIER_META } from '../lib/tiers.js';
import { fmtPct, fmtPrice, changeClass } from '../utils/format.js';

/**
 * Pick Board — the real-time, 3-TIER picks the trader actually executes himself.
 *
 * Blue-chip / Mid-cap / Penny are kept SEPARATE on purpose (the penny junk that
 * drowned the auto-bot is walled off and flagged HIGH RISK). Each pick carries a
 * REAL entry zone, a target taken from actual resistance structure, a stop, and
 * the risk:reward — never a made-up number. Probability-based, never a promise.
 *
 * Honesty note: PSX's data source has no company fundamentals (P/E, EPS, balance
 * sheet). What ranks a pick here is real: trend/stage structure, relative
 * strength vs KSE-100, live tape (buy pressure), liquidity tier, and real
 * announcements (a news/rights/circuit red flag drops a stock from the board).
 */
export default function PickBoard({ onSelect }) {
  const { pickBoard, runPickBoard, equityRows } = useMarket();
  const { blue, mid, penny, scanning, progress, scannedAt, regime } = pickBoard;

  // Auto-run once when the tab opens and nothing has been scanned yet.
  useEffect(() => {
    if (!scannedAt && !scanning && equityRows.length) runPickBoard();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [equityRows.length]);

  const scannedTime = scannedAt ? new Date(scannedAt).toLocaleString('en-PK', { hour12: true }) : null;
  const total = blue.length + mid.length + penny.length;
  const riskOff = regime?.state === 'Risk-Off';

  return (
    <div className="opps">
      <div className="opps__head">
        <div>
          <h2 className="opps__title">🎯 Pick Board — real-time picks, 3 tiers kept separate</h2>
          <p className="opps__sub">
            Blue-chip, mid-cap and penny shares are scanned and shown <b>separately</b>. Each pick has a real
            <b> buy zone, target (from actual resistance), stop and risk:reward</b> — the trade you place yourself.
            Ranked on real structure, relative strength, live tape and liquidity. <b>Probabilities, not guarantees.</b>
          </p>
        </div>
        <button className="btn-primary" onClick={runPickBoard} disabled={scanning || !equityRows.length}>
          {scanning ? `Scanning… ${progress}%` : scannedAt ? '↻ Refresh' : 'Scan the market'}
        </button>
      </div>

      {(scannedTime || scanning) && (
        <div className="opps__stamp">
          {scanning ? `Scanning all tiers… ${progress}%` : `As of ${scannedTime} · ${total} picks · press Refresh for live prices`}
          {regime && <span className={`regime-pill regime-pill--${riskOff ? 'off' : 'on'}`}>{regime.state}</span>}
        </div>
      )}
      {scanning && <div className="progress"><div className="progress__fill" style={{ width: `${progress}%` }} /></div>}
      {riskOff && !scanning && total > 0 && (
        <div className="pb-regime-warn">⚠️ Broad market is <b>Risk-Off</b> right now — even a good setup deserves smaller size and a quicker finger on the stop.</div>
      )}

      {!total && !scanning && (
        <Empty>{scannedAt
          ? 'No tier is offering a clean A-grade long setup right now — the market just isn’t giving one that meets the rules. Standing aside is a valid decision, not a missed trade.'
          : 'Press “Scan the market” to build the board. Results stay saved when you switch tabs.'}</Empty>
      )}

      <TierSection meta={TIER_META.blue}  picks={blue}  onSelect={onSelect} />
      <TierSection meta={TIER_META.mid}   picks={mid}   onSelect={onSelect} />
      <TierSection meta={TIER_META.penny} picks={penny} onSelect={onSelect} />

      {total > 0 && (
        <div className="sizer__note">
          A target is an <b>objective, not a promise</b> — enter inside the buy zone with the stop shown, and size every trade
          so a stop-out costs only 1–2% of your account. The app never guarantees a price will be reached.
        </div>
      )}
    </div>
  );
}

function TierSection({ meta, picks, onSelect }) {
  if (!picks.length) return null;
  return (
    <section className={`pb-tier pb-tier--${meta.key}`}>
      <div className="pb-tier__head">
        <h3 className="opps__group">{meta.emoji} {meta.label} <span className="muted">({picks.length})</span></h3>
        <span className={`pb-risk pb-risk--${meta.risk}`}>{meta.note}</span>
      </div>
      <div className="opp-grid">
        {picks.map((x) => <PickCard key={x.symbol} item={x} onSelect={onSelect} />)}
      </div>
    </section>
  );
}

function PickCard({ item, onSelect }) {
  const { symbol, name, changePct, price, levels, conviction, stageLabel, tags, upsidePct, riskReward, traderCall, warnings, pe } = item;
  const flag = warnings && warnings.find((w) => w.severity === 'medium');
  const callTone = traderCall === 'buy' ? 'buy' : traderCall === 'sell' ? 'sell' : 'neutral';
  return (
    <div className={`opp-card pb-card pb-card--${item.tier}`} onClick={() => onSelect(symbol)}>
      <div className="opp-card__top">
        <div className="opp-card__sym">
          <b>{symbol}</b>
          <span className="muted ellipsis">{name || ''}</span>
        </div>
        <div className="opp-score" title="Conviction (0–100)">{Math.round(conviction || 0)}</div>
      </div>

      <div className="opp-card__meta">
        <span className={`chg chg--${changeClass(changePct)}`}>{fmtPct(changePct)}</span>
        {price != null && <span className="opp-chip">Now {fmtPrice(price)}</span>}
        {upsidePct != null && <span className="pb-upside" title="Distance to first target">▲ {upsidePct.toFixed(1)}% to T1</span>}
        {riskReward != null && <span className="opp-chip">R:R {Number(riskReward).toFixed(1)}</span>}
        {pe != null && <span className="pb-pe" title="P/E ratio (trailing 12 months) — lower can mean cheaper, read with the trend">P/E {Number(pe).toFixed(1)}</span>}
      </div>

      <div className="opp-chips">
        {stageLabel && <span className="opp-chip">{stageLabel}</span>}
        {tags && tags.slice(1).map((t) => <span key={t} className="opp-chip">{t}</span>)}
      </div>

      {levels
        ? <TradeLevels levels={levels} actionable />
        : <div className="up-nolevels">No long-trade levels from the data yet — open it for the full read.</div>}

      {flag && <div className="pb-flag">⚠️ {flag.text || `${flag.type} — check News / Announcements before entering.`}</div>}

      <div className="opp-action">
        {callTone === 'buy'
          ? 'Setup is live — buy inside the zone as it holds, keep the stop. Don’t chase above the zone.'
          : 'Watch it — enter only inside the buy zone with the stop; skip it if it breaks down.'}
      </div>
    </div>
  );
}
