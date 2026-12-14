import React, { useMemo, useState } from 'react';
import { useMarket } from '../store/MarketContext.jsx';
import { fmtPrice } from '../utils/format.js';
import { getMarketStatus } from '../utils/marketStatus.js';
import { Empty } from './common.jsx';

/**
 * My Trades (Short-Term) — a USER-DRIVEN trade manager.
 * You buy a stock yourself and tell the app (symbol + qty + your buy price).
 * The app pulls Target 1/2/3 + a stop from its strategy engine, then manages the
 * trade live: targets light up as they print, the stop TRAILS up to lock profit,
 * you can SELL any time (your choice), and if you do nothing it AUTO-sells at the
 * final target or the trailing stop. 100% your real position — no auto-buying.
 */
const rs = (n) => `${n >= 0 ? '+' : '−'}Rs ${Math.abs(Math.round(n)).toLocaleString('en-PK')}`;
const rsPlain = (n) => `Rs ${Math.round(n).toLocaleString('en-PK')}`;
const when = (ms) => new Date(ms).toLocaleString('en-PK', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true });

export default function ShortTerm({ onSelect }) {
  const { shortTerm, addShortTermTrade, sellShortTermTrade, setShortTermStop, removeShortTermTrade, equityRows } = useMarket();
  const [sym, setSym] = useState('');
  const [qty, setQty] = useState('');
  const [price, setPrice] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const status = getMarketStatus();

  const priceOf = (s) => { const r = equityRows.find((x) => x.symbol === s); return r ? r.current : null; };
  const livePick = sym ? priceOf(sym) : null;

  const open = useMemo(() => (shortTerm || []).filter((t) => t.status === 'open'), [shortTerm]);
  const closed = useMemo(() => (shortTerm || []).filter((t) => t.status === 'closed').sort((a, b) => b.exitAt - a.exitAt), [shortTerm]);
  const realized = useMemo(() => closed.reduce((s, t) => s + (t.pl || 0), 0), [closed]);

  const submit = async () => {
    setErr('');
    const buyPx = Number(price) > 0 ? Number(price) : livePick;
    if (!sym) { setErr('Pehle symbol chuno.'); return; }
    if (!(Number(qty) > 0)) { setErr('Kitne share? Quantity daalo.'); return; }
    if (!(Number(buyPx) > 0)) { setErr('Buy price daalo (ya live price aane do).'); return; }
    setBusy(true);
    const res = await addShortTermTrade({ symbol: sym, qty, entry: buyPx });
    setBusy(false);
    if (!res.ok) { setErr(res.error || 'Add nahi hua.'); return; }
    setSym(''); setQty(''); setPrice('');
  };

  return (
    <div className="opps">
      <div className="opps__head"><div>
        <h2 className="opps__title">🎯 My Trades — apna short-term trade, app manage karega</h2>
        <p className="opps__sub">Jo stock aap khud lo (e.g. LUCK 410 pe), yahan add karo. App <b>Target 1/2/3 + stop</b> laga ke live chalayega — target lagte hi card roshan, stop upar trail (profit lock). Jab chaho khud <b>SELL</b> dabao; kuch na karo to final target ya trailing-stop pe <b>auto-sell</b>. Koi auto-buy nahi — position aapki apni hai.</p>
      </div></div>

      <div className={`regime ${status.open ? 'regime--pos' : 'regime--warn'}`}>
        <b>{status.open ? '🟢 Market open — targets/stop live track ho rahe hain' : '🔴 Market closed — positions held; auto-manage market khulte hi chalega'}</b>
        <span>Ye aapke apne trade ko track karta hai. Not financial advice — targets probability-based plan hain, guarantee nahi.</span>
      </div>

      {/* Add a trade */}
      <div className="card">
        <div className="card__head"><span>➕ Trade add karo</span></div>
        <div className="st-form">
          <label className="st-field">Symbol
            <input list="st-syms" value={sym} onChange={(e) => setSym(e.target.value.toUpperCase().trim())} placeholder="LUCK" />
            <datalist id="st-syms">{equityRows.map((r) => <option key={r.symbol} value={r.symbol}>{r.name}</option>)}</datalist>
          </label>
          <label className="st-field">Shares (qty)
            <input inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value.replace(/[^0-9]/g, ''))} placeholder="100" />
          </label>
          <label className="st-field">Buy price
            <input inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value.replace(/[^0-9.]/g, ''))} placeholder={livePick != null ? String(livePick) : '410'} />
          </label>
          <button className="btn-primary st-add" onClick={submit} disabled={busy}>{busy ? 'Plan bana raha…' : 'Add trade'}</button>
        </div>
        {sym && livePick != null && (
          <div className="muted small">Live {sym}: <b>{fmtPrice(livePick)}</b> {Number(price) > 0 ? '' : '· (buy price khaali chhodo to yehi use hoga)'}</div>
        )}
        {err && <div className="neg small" style={{ marginTop: 6 }}>{err}</div>}
      </div>

      {/* Open trades */}
      {open.length === 0 ? (
        <Empty>Abhi koi open trade nahi. Upar apna stock add karo — app target/stop laga ke manage karega.</Empty>
      ) : open.map((t) => (
        <TradeCard key={t.id} t={t} live={priceOf(t.symbol)} onSelect={onSelect}
          onSell={(reason) => { const px = priceOf(t.symbol) ?? t.entry; if (window.confirm(`${t.symbol} abhi @ ${fmtPrice(px)} bech dein? (${t.qty} shares)`)) sellShortTermTrade(t.id, px, reason); }}
          onStop={(v) => setShortTermStop(t.id, v)}
          onRemove={() => { if (window.confirm('Ye trade hata dein? (koi sell record nahi banega)')) removeShortTermTrade(t.id); }}
        />
      ))}

      {/* Closed history */}
      {closed.length > 0 && (
        <div className="pt-history">
          <div className="opps__group" style={{ marginBottom: 4 }}>📅 Closed trades ({closed.length}) · realized {rs(realized)}</div>
          {closed.map((t) => {
            const win = (t.pl || 0) > 0;
            const plPct = t.entry ? ((t.exit - t.entry) / t.entry) * 100 : 0;
            return (
              <div key={t.id} className={`pt-trade pt-trade--${win ? 'win' : (t.pl < 0 ? 'loss' : 'flat')}`}>
                <div className="pt-trade__top">
                  <div className="pt-trade__sym">
                    <b className="link" onClick={() => onSelect(t.symbol)}>{t.symbol}</b>
                    <span className={`pt-badge pt-badge--${win ? 'win' : (t.pl < 0 ? 'loss' : 'flat')}`}>{win ? '🎯 PROFIT' : (t.pl < 0 ? '⛔ LOSS' : '➖ FLAT')}</span>
                  </div>
                  <span className="muted small">{when(t.exitAt)}</span>
                </div>
                <div className="pt-trade__legs">
                  <div className="pt-leg pt-leg--buy"><span className="pt-leg__k">🟢 Bought</span><span className="pt-leg__v">{t.qty} sh @ {fmtPrice(t.entry)}</span><span className="pt-leg__amt">{rsPlain(t.entry * t.qty)}</span></div>
                  <div className="pt-leg pt-leg--sell"><span className="pt-leg__k">🔴 Sold</span><span className="pt-leg__v">@ {fmtPrice(t.exit)}</span><span className="pt-leg__amt">{rsPlain(t.exit * t.qty)}</span></div>
                </div>
                {t.exitReason && <div className="pt-trade__why"><span className="muted">Exit:</span> {t.exitReason}</div>}
                <div className={`pt-trade__foot pt-trade__foot--${win ? 'win' : (t.pl < 0 ? 'loss' : 'flat')}`}>
                  <span className="pt-foot__label">{win ? 'Profit' : (t.pl < 0 ? 'Loss' : 'Net')}</span>
                  <span className="pt-foot__pl">{rs(t.pl)} <span className="pt-foot__pct">({plPct >= 0 ? '+' : ''}{plPct.toFixed(1)}%)</span>{t.plNet != null && <span className="muted small"> · after costs {rs(t.plNet)}</span>}</span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** One open trade — the live "strategy card" the user asked for. */
function TradeCard({ t, live, onSell, onStop, onRemove, onSelect }) {
  const [stopEdit, setStopEdit] = useState('');
  const px = live != null ? live : t.entry;
  const invested = t.entry * t.qty;
  const nowValue = px * t.qty;
  const pl = (px - t.entry) * t.qty;
  const plPct = t.entry ? ((px - t.entry) / t.entry) * 100 : 0;
  const nextTargetIdx = (t.targets || []).findIndex((_, i) => !(t.hit || []).includes(i));

  return (
    <div className={`card st-card ${pl >= 0 ? 'st-card--up' : 'st-card--down'}`}>
      <div className="st-card__head">
        <div className="st-card__sym">
          <b className="link" onClick={() => onSelect(t.symbol)}>{t.symbol}</b>
          <span className="muted ellipsis">{t.name}</span>
        </div>
        <button className="st-x" title="Remove (no sell record)" onClick={onRemove}>×</button>
      </div>

      {/* Position + live P/L */}
      <div className="st-grid">
        <div className="st-cell"><span>Shares</span><b>{t.qty}</b></div>
        <div className="st-cell"><span>Buy price</span><b>{fmtPrice(t.entry)}</b></div>
        <div className="st-cell"><span>Invested</span><b>{rsPlain(invested)}</b></div>
        <div className="st-cell"><span>Now</span><b>{fmtPrice(px)}</b></div>
        <div className="st-cell"><span>Value now</span><b>{rsPlain(nowValue)}</b></div>
        <div className={`st-cell st-cell--pl ${pl >= 0 ? 'pos' : 'neg'}`}><span>Profit / Loss</span><b>{rs(pl)} ({plPct >= 0 ? '+' : ''}{plPct.toFixed(1)}%)</b></div>
      </div>

      {/* Quality / prediction from the engine */}
      {(t.conviction != null || t.netRR != null || t.stage != null) && (
        <div className="st-pred">
          {t.stage != null && <span className={`st-chip ${t.stage === 2 ? 'st-chip--good' : t.stage === 4 ? 'st-chip--bad' : ''}`}>Stage {t.stage}{t.stage === 2 ? ' · up-trend' : t.stage === 4 ? ' · downtrend ⚠' : ''}</span>}
          {t.conviction != null && <span className="st-chip">Conviction {Math.round(t.conviction)}</span>}
          {t.netRR != null && <span className={`st-chip ${t.netRR >= 1.3 ? 'st-chip--good' : t.netRR < 1 ? 'st-chip--bad' : ''}`}>net R:R {t.netRR.toFixed(1)}:1</span>}
        </div>
      )}
      {t.note && <div className="muted small st-note">⚠ {t.note}</div>}

      {/* Target ladder */}
      <div className="st-ladder">
        <div className="st-ladder__title">Targets — profit ladder</div>
        {(t.targets || []).map((tp, i) => {
          const hit = (t.hit || []).includes(i);
          const isNext = i === nextTargetIdx;
          const gain = t.entry ? ((tp - t.entry) / t.entry) * 100 : 0;
          const gainRs = (tp - t.entry) * t.qty;
          const isFinal = i === t.targets.length - 1;
          return (
            <div key={i} className={`st-rung ${hit ? 'st-rung--hit' : ''} ${isNext ? 'st-rung--next' : ''}`}>
              <span className="st-rung__lab">{hit ? '✅' : isNext ? '🎯' : '•'} Target {i + 1}{isFinal ? ' (auto-sell)' : ''}</span>
              <span className="st-rung__px">{fmtPrice(tp)}</span>
              <span className="st-rung__gain pos">+{gain.toFixed(1)}% · {rs(gainRs)}</span>
              <span className="st-rung__state">{hit ? 'HIT' : isNext ? 'active' : 'waiting'}</span>
            </div>
          );
        })}
      </div>

      {/* Stop (editable) */}
      <div className="st-stop">
        <span className="st-stop__lab">{t.trail ? '🛡️ Trailing stop (profit locked)' : 'Stop (auto-sell below)'}</span>
        <b className={t.trail ? 'pos' : 'neg'}>{fmtPrice(t.stop)}</b>
        <input className="st-stop__in" inputMode="decimal" placeholder="edit"
          value={stopEdit} onChange={(e) => setStopEdit(e.target.value.replace(/[^0-9.]/g, ''))} />
        <button className="link-btn" onClick={() => { if (Number(stopEdit) > 0) { onStop(stopEdit); setStopEdit(''); } }}>Set</button>
      </div>

      {/* Manual actions — YOUR choice */}
      <div className="st-actions">
        <button className="btn-primary st-sell" onClick={() => onSell('manual sell')}>SELL now @ {fmtPrice(px)} · {rs(pl)}</button>
        <span className="muted small">Jahan chaho becho — ya chhod do, app target/stop pe khud bech dega.</span>
      </div>
    </div>
  );
}
