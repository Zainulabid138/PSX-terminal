import React, { useMemo, useState, useEffect } from 'react';
import { useMarket } from '../store/MarketContext.jsx';
import { fmtPrice } from '../utils/format.js';
import { getMarketStatus } from '../utils/marketStatus.js';
import { coachProfile } from '../lib/autoCoach.js';
import { tradeStats } from '../lib/paperStats.js';
import { Empty } from './common.jsx';

/**
 * Paper Trading — a RISK-FREE proof. The app trades VIRTUAL money using its own
 * buy signals and exits at the stop/target automatically, so you can watch
 * whether the calls make money without risking a single rupee. Nothing real is
 * bought or sold; whole shares only, just like a real PSX account.
 */
const rs = (n) => `Rs ${Math.round(n).toLocaleString('en-PK')}`;
const rs2 = (n) => `Rs ${Number(n).toLocaleString('en-PK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const when = (ms) => new Date(ms).toLocaleString('en-PK', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true });
const clock = (ms) => (ms ? new Date(ms).toLocaleTimeString('en-PK', { hour: '2-digit', minute: '2-digit', hour12: true }) : '—');
const dayLabel = (ms) => new Date(ms).toLocaleDateString('en-PK', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });
const dayKeyOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const heldDur = (a, b) => { if (!a || !b) return ''; const m = Math.max(0, Math.round((b - a) / 60000)); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`; };
// Add N trading days (skip Sat/Sun — PSX is closed) to a timestamp.
const addTradingDays = (startMs, n) => { const d = new Date(startMs); let added = 0; while (added < n) { d.setDate(d.getDate() + 1); const wd = d.getDay(); if (wd !== 0 && wd !== 6) added += 1; } return d.getTime(); };
const shortDate = (ms) => new Date(ms).toLocaleDateString('en-PK', { weekday: 'short', day: '2-digit', month: 'short' });

export default function PaperTrading({ onSelect }) {
  const { paper, startPaper, resetPaper, equityRows, setPaperPriority } = useMarket();
  const [cap, setCap] = useState('');
  const [prio, setPrio] = useState('');
  const priority = paper?.priority || [];
  const addPriority = (s) => {
    const v = String(s ?? prio).toUpperCase().trim();
    if (!v) return;
    if (!priority.includes(v)) setPaperPriority([...priority, v]);
    setPrio('');
  };
  const removePriority = (s) => setPaperPriority(priority.filter((x) => x !== s));
  const status = getMarketStatus();
  const priceOf = (sym) => { const r = equityRows.find((x) => x.symbol === sym); return r ? r.current : null; };
  const breadth = useMemo(() => {
    const up = equityRows.filter((r) => (r.changePct || 0) > 0).length;
    const down = equityRows.filter((r) => (r.changePct || 0) < 0).length;
    const tot = up + down;
    return { up, down, downPct: tot ? (down / tot) * 100 : 0 };
  }, [equityRows]);
  const redMarket = breadth.downPct >= 58;

  const stats = useMemo(() => {
    if (!paper) return null;
    const pos = paper.positions.map((p) => {
      const price = priceOf(p.symbol) ?? p.entry;
      const value = price * p.qty;
      const pl = (price - p.entry) * p.qty;
      const plPct = p.entry ? ((price - p.entry) / p.entry) * 100 : 0;
      const invested = p.entry * p.qty;                                   // paisa jo is share me laga
      const riskRs = p.stop != null ? (p.entry - p.stop) * p.qty : null;  // stop tak gaye to kitna doob sakta hai
      const rewardRs = p.target != null ? (p.target - p.entry) * p.qty : null; // target laga to kitna banega
      const rrGross = (riskRs && rewardRs && riskRs > 0) ? rewardRs / riskRs : null;
      const toStopPct = (p.stop != null && price) ? ((price - p.stop) / price) * 100 : null;   // stop kitna neeche
      const toTargetPct = (p.target != null && price) ? ((p.target - price) / price) * 100 : null; // target kitna upar
      const daysHeld = Math.max(1, Math.round((Date.now() - p.openedAt) / 86400000));
      // HONEST estimate of how long to the target — from the target move at a
      // typical ~1.2%/day favourable drift for a qualifying short-term setup.
      // It's a planning window shown as a range, NOT a promise or an auto-sell.
      const tgtMovePct = (p.target != null && p.entry) ? ((p.target - p.entry) / p.entry) * 100 : null;
      let estDaysMin = null, estDaysMax = null, holdUntil = null;
      if (tgtMovePct != null && tgtMovePct > 0) {
        const base = Math.min(20, Math.max(2, Math.round(tgtMovePct / 1.2)));
        estDaysMin = Math.max(2, Math.round(base * 0.7));
        estDaysMax = Math.min(25, Math.max(estDaysMin + 1, Math.round(base * 1.4)));
        holdUntil = addTradingDays(p.openedAt, estDaysMax);
      }
      return { ...p, price, value, pl, plPct, invested, riskRs, rewardRs, rrGross, toStopPct, toTargetPct, daysHeld, estDaysMin, estDaysMax, holdUntil };
    });
    const holdingsValue = pos.reduce((s, p) => s + p.value, 0);
    const equity = paper.cash + holdingsValue;
    const pl = equity - paper.startCapital;
    const plPct = paper.startCapital ? (pl / paper.startCapital) * 100 : 0;
    const closed = paper.closed || [];
    const wins = closed.filter((c) => c.pl > 0.005).length;
    const losses = closed.filter((c) => c.pl < -0.005).length;
    const flats = closed.length - wins - losses;
    const decisive = wins + losses;
    const realized = closed.reduce((s, c) => s + c.pl, 0);
    // Group closed trades by the DAY they were closed — newest day first.
    const groups = {};
    for (const c of closed) {
      const k = dayKeyOf(c.exitAt);
      if (!groups[k]) groups[k] = { key: k, label: dayLabel(c.exitAt), trades: [], pl: 0, wins: 0, losses: 0, flats: 0 };
      const g = groups[k];
      g.trades.push(c);
      g.pl += c.pl;
      if (c.pl > 0.005) g.wins += 1; else if (c.pl < -0.005) g.losses += 1; else g.flats += 1;
    }
    const byDay = Object.values(groups).sort((a, b) => b.key.localeCompare(a.key));
    for (const g of byDay) g.trades.sort((a, b) => b.exitAt - a.exitAt);
    return { pos, holdingsValue, equity, pl, plPct, closed, wins, losses, flats, winRate: decisive ? (wins / decisive) * 100 : 0, realized, byDay };
  }, [paper, equityRows]);

  // --- Start screen ---
  if (!paper) {
    const capNum = Number(cap);
    const capOk = capNum >= 1000;
    const quick = [50000, 100000, 200000, 500000];
    // Always CONFIRM the amount before starting — never silently use a default.
    const begin = (mode) => {
      if (!capOk) { window.alert('Pehle apni investment raqam daalo (kam se kam Rs 1,000) — jitne paise se shuru karna hai.'); return; }
      const label = mode === 'swing' ? '📈 Short-Term Investing' : '⚡ Intraday (day trading)';
      if (mode === 'intraday' && !window.confirm('Day trading har round-trip pe ~0.6–0.9% cost + CGT khaata hai. App ke apne backtest mein ye costs ke baad LOSS deता hai, jabke KSE-100 bas hold karne se chadh gaya. Short-Term Investing recommended hai.\n\nPhir bhi day-trading shuru karein (seekhne ke liye)?')) return;
      if (!window.confirm(`${label}\n\nRs ${capNum.toLocaleString('en-PK')} se virtual run shuru karein?`)) return;
      startPaper(cap, mode);
    };
    return (
      <div className="opps">
        <div className="opps__head"><div>
          <h2 className="opps__title">🧪 Paper Trading — let the AI prove itself (risk-free)</h2>
          <p className="opps__sub">Virtual (nakli) paise se app khud trade karta hai — dekho ke calls profit deti hain ya nahi. Asli paisa kabhi nahi lagta.</p>
        </div></div>
        <div className="card">
          <div className="card__head"><span>① Apni investment raqam daalo</span></div>
          <div className="pt-cap">
            <span className="pt-cap__rs">Rs</span>
            <input className="pt-cap__in" type="text" inputMode="numeric" pattern="[0-9]*" value={cap}
              onChange={(e) => setCap(e.target.value.replace(/[^0-9]/g, ''))}
              placeholder="jitne paise se shuru karna hai — e.g. 200000" autoFocus />
          </div>
          <div className="pt-cap__quick">
            {quick.map((q) => (
              <button key={q} className={`pt-cap__chip ${capNum === q ? 'active' : ''}`} onClick={() => setCap(String(q))}>
                Rs {q.toLocaleString('en-PK')}
              </button>
            ))}
          </div>
          <div className="muted small">Ye nakli paisa hai (koi asli account se connected nahi). Apni asli trading raqam daalo taaki result aapke paimane pe dikhe. {cap && !capOk && <span className="neg">· kam se kam Rs 1,000.</span>}</div>

          <div className="card__head" style={{ marginTop: 16 }}><span>② Tareeqa chuno</span></div>
          <div className="pt-modes">
            <button className="pt-mode pt-mode--primary" onClick={() => begin('swing')}>
              <b>📈 Short-Term Investing (recommended) — hold a few days</b>
              <span>Buys only <b>blue-chip / mid stocks in a confirmed up-trend</b> on a fresh dip-turn, where the reward:risk still clears <b>~1.2:1 AFTER costs + CGT</b>, and holds for days. Exits at the target, the stop, or the moment the <b>up-trend breaks</b> (turns down / loses the 50-day line) — so a good stock isn't ridden all the way down. <b>Far fewer trades = far less cost drag.</b> On PSX this is the honest way to beat fees.</span>
            </button>
            <button className="pt-mode" onClick={() => begin('intraday')}>
              <b>⚡ Intraday (day trading) — ⚠ costs usually win</b>
              <span>Takes A+ same-day setups and is flat by close. <b>Honest warning:</b> every round-trip pays heavy costs + CGT, so day trading bleeds for most retail — the app's backtest confirmed it's net-negative. Kept for learning only, <b>not recommended</b>.</span>
            </button>
          </div>
          <div className="sizer__note">Up to 3 positions, each sized to risk <b>1% of equity</b>. It waits for the <b>best</b> setups rather than churning — no guarantee of profit (no system is), but being selective and trading less is what stops the loss bleed. Rights-issue / distribution / penny stocks excluded. Acts automatically while the app is open during market hours (Mon–Thu 9:30–3:30). Whole shares only.</div>
        </div>
      </div>
    );
  }

  const modeLabel = (paper.mode || 'swing') === 'intraday' ? '⚡ Intraday (day trading)' : '📈 Short-Term Investing (multi-day)';

  // --- Active run ---
  return (
    <div className="opps">
      <div className="opps__head">
        <div>
          <h2 className="opps__title">🧪 Paper Trading — AI is trading virtual money</h2>
          <p className="opps__sub">{modeLabel} · started {when(paper.startedAt)} with {rs(paper.startCapital)}. 100% simulated.</p>
        </div>
        <button className="link-btn" onClick={() => { if (window.confirm('Reset the paper run? This clears all virtual trades.')) resetPaper(); }}>↺ Reset run</button>
      </div>

      <div className="regime regime--warn">
        <b>{status.open ? '🟢 Market open — the AI is actively trading & prices are live' : '🔴 Market closed — positions held; P/L updates when the market reopens'}</b>
        <span>This is a risk-free simulation of the app's own buy signals, using whole shares like a real account. It is NOT a guarantee of future results — a short run is a small sample.</span>
      </div>

      {status.open && redMarket && (
        <div className="regime regime--neg">
          <b>🔴 Market is broadly RED ({breadth.downPct.toFixed(0)}% of stocks down)</b>
          <span>The AI is <b>holding off on new buys</b> — it won't fight a falling market ("sab girega"). It will resume entering when breadth improves. Existing positions are still managed normally.</span>
        </div>
      )}

      <AutoCoachBanner closed={paper.closed} />

      {/* My priority stocks — agent checks these first */}
      <div className="card">
        <div className="card__head"><span>⭐ My Priority Stocks — agent inhe PEHLE dekhega</span></div>
        <div className="sizer__note">Apne stocks yahan add karo. Har scan me agent <b>pehle inko</b> dekhega — agar inme koi <b>A+ setup</b> hoga to wahi lega; agar inka mamla theek na ho to <b>bahar ke stocks</b> pe jayega. Quality gate inpe bhi lagta hai, to kharab setup phir bhi nahi lega.</div>
        <div className="pt-prio">
          <input
            list="pt-prio-syms"
            value={prio}
            onChange={(e) => setPrio(e.target.value.toUpperCase())}
            onKeyDown={(e) => e.key === 'Enter' && addPriority()}
            placeholder="Symbol add karo — e.g. OGDC, HUBC, MEHT…"
          />
          <datalist id="pt-prio-syms">{equityRows.map((r) => <option key={r.symbol} value={r.symbol} />)}</datalist>
          <button className="btn-primary" onClick={() => addPriority()}>Add</button>
        </div>
        {priority.length > 0 ? (
          <div className="pt-prio-chips">
            {priority.map((s) => (
              <span key={s} className="pt-chip">
                <b className="link" onClick={() => onSelect(s)}>{s}</b>
                <button className="pt-chip__x" onClick={() => removePriority(s)} title="Remove">×</button>
              </span>
            ))}
          </div>
        ) : <span className="muted small">Abhi koi priority stock nahi — agent poore market me se best A+ setup dhoondega.</span>}
      </div>

      {/* Equity summary */}
      <div className="jr-stats">
        <div className="stat-card"><div className="stat-card__label">Total Equity</div><div className="stat-card__value">{rs(stats.equity)}</div><div className="stat-card__sub">started {rs(paper.startCapital)}</div></div>
        <div className={`stat-card ${stats.pl >= 0 ? 'stat-card--pos' : 'stat-card--neg'}`}><div className="stat-card__label">Total P/L</div><div className="stat-card__value">{stats.pl >= 0 ? '+' : ''}{rs(stats.pl)}</div><div className="stat-card__sub">{stats.plPct >= 0 ? '+' : ''}{stats.plPct.toFixed(2)}%</div></div>
        <div className="stat-card"><div className="stat-card__label">Cash / Invested</div><div className="stat-card__value">{rs(paper.cash)}</div><div className="stat-card__sub">in stocks {rs(stats.holdingsValue)}</div></div>
        <div className="stat-card"><div className="stat-card__label">Closed trades</div><div className="stat-card__value">{stats.closed.length}</div><div className="stat-card__sub">{stats.closed.length ? `${stats.wins}W / ${stats.losses}L${stats.flats ? ` / ${stats.flats}F` : ''} · ${stats.winRate.toFixed(0)}% win` : 'none yet'}</div></div>
      </div>

      <ProStats closed={paper.closed} startCapital={paper.startCapital} equity={stats.equity} botReturnPct={stats.plPct} startedAt={paper.startedAt} />

      {/* Open positions */}
      <div className="card">
        <div className="card__head"><span>Open Positions ({stats.pos.length}/3)</span></div>
        {!stats.pos.length && <Empty>{status.open ? 'No open positions yet — the AI opens one when a fresh buy signal appears (scans every few minutes).' : 'No open positions. The AI will buy when it finds a signal during market hours.'}</Empty>}
        {stats.pos.map((p) => (
          <div key={p.id} className="pt-pos" onClick={() => onSelect(p.symbol)}>
            <div className="pt-pos__top">
              <div className="pt-pos__id">
                <b className="link">{p.symbol}</b>
                <span className="muted small">×{p.qty} shares @ {fmtPrice(p.entry)}</span>
              </div>
              <div className="pt-pos__now">
                <span className="muted small">Now {fmtPrice(p.price)}</span>
                <span className={p.pl >= 0 ? 'pos bold' : 'neg bold'}>{p.pl >= 0 ? '+' : ''}{rs(p.pl)} ({p.plPct >= 0 ? '+' : ''}{p.plPct.toFixed(1)}%)</span>
              </div>
            </div>
            <div className="pt-pos__grid">
              <div className="pt-cell">
                <span className="pt-cell__k">💰 Invested</span>
                <span className="pt-cell__v">{rs(p.invested)}</span>
              </div>
              <div className="pt-cell">
                <span className="pt-cell__k">📊 Value now</span>
                <span className="pt-cell__v">{rs(p.value)}</span>
              </div>
              <div className="pt-cell">
                <span className="pt-cell__k">⛔ At risk · stop {fmtPrice(p.stop)}</span>
                <span className="pt-cell__v neg">{p.riskRs != null ? `−${rs(p.riskRs)}` : '—'}{p.toStopPct != null ? ` · ${p.toStopPct.toFixed(1)}% away` : ''}</span>
              </div>
              <div className="pt-cell">
                <span className="pt-cell__k">🎯 Reward · tgt {p.target ? fmtPrice(p.target) : '—'}</span>
                <span className="pt-cell__v pos">{p.rewardRs != null ? `+${rs(p.rewardRs)}` : '—'}{p.toTargetPct != null ? ` · ${p.toTargetPct.toFixed(1)}% away` : ''}</span>
              </div>
            </div>
            <div className="pt-pos__plan">
              <span className="pt-pill">📅 Held: Day {p.daysHeld}</span>
              {p.estDaysMin != null && <span className="pt-pill">⏳ Plan: ~{p.estDaysMin}–{p.estDaysMax} trading days <span className="muted">(est.)</span></span>}
              {p.holdUntil && <span className="pt-pill">🔔 Review by ~{shortDate(p.holdUntil)}</span>}
              {p.rrGross && <span className="pt-pill">⚖ R:R {p.rrGross.toFixed(1)}:1</span>}
            </div>
            {p.reason && <div className="pt-pos__why muted small">{p.reason}</div>}
          </div>
        ))}
      </div>

      {/* Closed trades — grouped day-wise, each with full bought/sold detail */}
      {stats.closed.length > 0 && (
        <div className="pt-history">
          <div className="opps__group" style={{ marginBottom: 4 }}>📅 Trade History — day by day ({stats.closed.length} trades · realized {stats.realized >= 0 ? '+' : ''}{rs(stats.realized)})</div>
          {stats.byDay.map((g) => (
            <div key={g.key} className="pt-day">
              <div className="pt-day__head">
                <b>{g.label}</b>
                <span className="pt-day__stat">
                  <span className={g.pl >= 0 ? 'pos bold' : 'neg bold'}>{g.pl >= 0 ? '+' : ''}{rs(g.pl)}</span>
                  <span className="muted">· {g.wins}W / {g.losses}L{g.flats ? ` / ${g.flats}F` : ''} · {g.trades.length} trades</span>
                </span>
              </div>
              <div className="pt-day__body">
                {g.trades.map((c) => {
                  const win = c.pl > 0.005; const loss = c.pl < -0.005;
                  const tag = win ? 'WIN' : loss ? 'LOSS' : 'FLAT';
                  const ico = win ? '🎯' : loss ? '⛔' : '➖';
                  const plPct = c.entry ? ((c.exit - c.entry) / c.entry) * 100 : 0;
                  const buyAmt = c.entry * c.qty;
                  const sellAmt = c.exit * c.qty;
                  return (
                    <div key={c.id} className={`pt-trade pt-trade--${win ? 'win' : loss ? 'loss' : 'flat'}`}>
                      <div className="pt-trade__top">
                        <div className="pt-trade__sym">
                          <b className="link" onClick={() => onSelect(c.symbol)}>{c.symbol}</b>
                          <span className={`pt-badge pt-badge--${win ? 'win' : loss ? 'loss' : 'flat'}`}>{ico} {tag}</span>
                        </div>
                        <span className="muted small">held {heldDur(c.openedAt, c.exitAt)}</span>
                      </div>
                      <div className="pt-trade__legs">
                        <div className="pt-leg pt-leg--buy">
                          <span className="pt-leg__k">🟢 Bought</span>
                          <span className="pt-leg__v"><b>{clock(c.openedAt)}</b> · {c.qty} sh @ {fmtPrice(c.entry)}</span>
                          <span className="pt-leg__amt">{rs(buyAmt)}</span>
                        </div>
                        <div className="pt-leg pt-leg--sell">
                          <span className="pt-leg__k">🔴 Sold</span>
                          <span className="pt-leg__v"><b>{clock(c.exitAt)}</b> @ {fmtPrice(c.exit)}</span>
                          <span className="pt-leg__amt">{rs(sellAmt)}</span>
                        </div>
                      </div>
                      {c.exitReason && <div className="pt-trade__why"><span className="muted">Exit:</span> {c.exitReason}</div>}
                      {c.reason && <div className="pt-trade__why"><span className="muted">Entry:</span> {c.reason}</div>}
                      <div className={`pt-trade__foot pt-trade__foot--${win ? 'win' : loss ? 'loss' : 'flat'}`}>
                        <span className="pt-foot__label">{win ? 'Profit' : loss ? 'Loss' : 'Net'}</span>
                        <span className="pt-foot__pl">{c.pl >= 0 ? '+' : ''}{rs(c.pl)} <span className="pt-foot__pct">({plPct >= 0 ? '+' : ''}{plPct.toFixed(1)}%)</span></span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="sizer__note">Equity = cash + current value of open positions. P/L now <b>includes</b> realistic slippage, brokerage/fees and CGT (approximate PSX-retail costs), and each trade is sized to risk <b>1% of equity</b>. <b>At risk</b> = loss if the stop hits; <b>Reward</b> = gain if the target hits. The <b>hold window (~days)</b> is an <b>estimate</b> from the target move at a typical pace — a planning guide, <b>not a promise</b>; the bot actually exits at the target, the stop, or the moment the up-trend breaks (whichever comes first). This proves the signal logic on paper — promising results build confidence, but never guarantee the same with real money.</div>
    </div>
  );
}

/**
 * Auto-Coach banner — shows the bot's current self-set discipline stance (tight
 * when recent form is poor, relaxed when it's winning) and WHY, in plain words.
 * Same coachProfile() the bot uses, so what you see is exactly what it's doing.
 */
function AutoCoachBanner({ closed }) {
  const c = coachProfile(closed || []);
  const st = c.strictness;
  const wr = c.stats.winRate != null ? `${Math.round(c.stats.winRate * 100)}%` : '—';
  const tone = st === 'tight' ? 'neg' : st === 'relaxed' ? 'pos' : 'warn';
  const icon = st === 'tight' ? '🛡️' : st === 'relaxed' ? '✅' : '🧭';
  const label = st === 'tight' ? 'CAUTIOUS (self-tightened)' : st === 'relaxed' ? 'NORMAL (form healthy)' : 'STEADY (building record)';
  return (
    <div className={`regime regime--${tone} coach-banner`}>
      <b>{icon} Auto-Coach: {label}</b>
      <span>
        The app read its own last {c.stats.n || 0} trades (win rate {wr}) and set itself to:
        {' '}<b>{c.minConfs}+ confirmations</b>, <b>max {c.maxEntriesPerDay} trades/day</b>,
        {' '}<b>{c.tier1Only ? 'blue-chips only' : 'blue-chip + mid'}</b>, buy within <b>{((c.chaseCap - 1) * 100).toFixed(1)}% of value</b>.
        {c.reason ? <><br /><span className="muted">Why: {c.reason}</span></> : null}
        <br /><span className="muted">It loosens automatically as results improve — you don't have to tune it.</span>
      </span>
    </div>
  );
}

/**
 * ProStats — the numbers that actually say whether an edge exists: expectancy
 * (avg Rs/trade), profit factor, realized payoff (reward:risk), max drawdown,
 * an equity curve, and the honest benchmark — did the bot beat KSE-100 over the
 * same period? P/L now includes slippage + brokerage/fees + CGT.
 */
function ProStats({ closed, startCapital, equity, botReturnPct, startedAt }) {
  const { getKse100Return } = useMarket();
  const [bench, setBench] = useState(null); // KSE-100 % over the run
  useEffect(() => {
    let live = true;
    if (getKse100Return && startedAt) getKse100Return(startedAt).then((r) => { if (live) setBench(r); }).catch(() => {});
    return () => { live = false; };
  }, [getKse100Return, startedAt, closed && closed.length]);

  const s = useMemo(() => tradeStats(closed || [], startCapital || 0, equity), [closed, startCapital, equity]);
  const rs0 = (x) => `${x >= 0 ? '+' : '−'}Rs ${Math.abs(Math.round(x)).toLocaleString()}`;
  const pf = s.profitFactor === Infinity ? '∞' : s.profitFactor.toFixed(2);
  const alpha = bench != null && botReturnPct != null ? botReturnPct - bench : null;

  if (!s.n) return (
    <div className="card"><div className="card__head"><span>📊 Performance (realistic — costs included)</span></div>
      <Empty>No closed trades yet. Once the bot closes a few trades you’ll see expectancy, profit factor, drawdown, an equity curve, and how it did vs KSE-100.</Empty>
    </div>
  );

  return (
    <div className="card">
      <div className="card__head"><span>📊 Performance <span className="muted">· realistic (slippage + brokerage/fees + CGT)</span></span></div>
      <div className="pstat-grid">
        <Pstat k="Expectancy" v={rs0(s.expectancy)} sub="avg per trade" tone={s.expectancy >= 0 ? 'pos' : 'neg'} />
        <Pstat k="Profit factor" v={pf} sub="gross win ÷ loss" tone={s.profitFactor >= 1 ? 'pos' : 'neg'} />
        <Pstat k="Payoff (R:R)" v={s.payoff ? s.payoff.toFixed(2) : '—'} sub="avg win ÷ avg loss" tone={s.payoff >= 1.5 ? 'pos' : s.payoff >= 1 ? '' : 'neg'} />
        <Pstat k="Max drawdown" v={`−Rs ${Math.round(s.maxDD).toLocaleString()}`} sub={`${s.maxDDpct.toFixed(1)}% from peak`} tone="neg" />
        <Pstat k="Avg win / loss" v={`+${Math.round(s.avgWin).toLocaleString()} / −${Math.round(s.avgLoss).toLocaleString()}`} sub="Rs" />
        <Pstat k="vs KSE-100" v={bench == null ? '…' : `${alpha >= 0 ? '+' : ''}${alpha.toFixed(1)}%`} sub={bench == null ? 'loading' : `you ${botReturnPct.toFixed(1)}% · index ${bench.toFixed(1)}%`} tone={alpha == null ? '' : alpha >= 0 ? 'pos' : 'neg'} />
      </div>
      <EquityCurve curve={s.curve} startCapital={startCapital} />
      <div className="sizer__note">
        <b>Expectancy</b> is the one that matters: positive = the edge makes money per trade after costs; negative = it bleeds.
        <b> Profit factor</b> &gt; 1 and <b>payoff</b> ≥ 1.5 are the targets. Beating <b>KSE-100</b> is the real test — if the index made more, just buying the index was better.
        Costs are PSX-retail approximations, not exact.
      </div>
    </div>
  );
}

function Pstat({ k, v, sub, tone = '' }) {
  return (
    <div className={`pstat ${tone ? `pstat--${tone}` : ''}`}>
      <div className="pstat__k">{k}</div>
      <div className="pstat__v">{v}</div>
      <div className="pstat__sub">{sub}</div>
    </div>
  );
}

function EquityCurve({ curve, startCapital }) {
  if (!curve || curve.length < 2) return null;
  const W = 600, H = 70, pad = 4;
  const eqs = curve.map((p) => p.eq);
  const min = Math.min(...eqs, startCapital), max = Math.max(...eqs, startCapital);
  const span = max - min || 1;
  const x = (i) => pad + (i / (curve.length - 1)) * (W - 2 * pad);
  const y = (eq) => H - pad - ((eq - min) / span) * (H - 2 * pad);
  const pts = curve.map((p, i) => `${x(i).toFixed(1)},${y(p.eq).toFixed(1)}`).join(' ');
  const last = curve[curve.length - 1].eq;
  const up = last >= startCapital;
  const baseY = y(startCapital).toFixed(1);
  return (
    <div className="eqcurve">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="eqcurve__svg">
        <line x1="0" y1={baseY} x2={W} y2={baseY} className="eqcurve__base" />
        <polyline points={pts} className={`eqcurve__line ${up ? 'up' : 'down'}`} fill="none" />
      </svg>
      <div className="eqcurve__cap"><span className="muted">Equity curve — start {Math.round(startCapital).toLocaleString()} → now {Math.round(last).toLocaleString()}</span></div>
    </div>
  );
}
