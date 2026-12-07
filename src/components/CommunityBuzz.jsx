import React, { useMemo, useState } from 'react';
import { useMarket } from '../store/MarketContext.jsx';

/**
 * CommunityBuzz
 * -------------
 * VIEW-ONLY aggregation of what people are saying about a PSX stock:
 *   • Investify.pk community discussion (primary — PSX-specific, live, sentiment)
 *   • TradingView public ideas (secondary)
 * These are OTHER PEOPLE'S unverified opinions — NOT signals. The app's honesty
 * rule holds: nothing is fabricated; if nothing parses we say so plainly.
 */
export default function CommunityBuzz({ onSelect }) {
  const { equityRows, getBuzz } = useMarket();
  const [sym, setSym] = useState('');
  const [state, setState] = useState(null); // { loading, symbol, investify, tradingview }

  const symbols = useMemo(() => equityRows.map((r) => r.symbol).sort(), [equityRows]);
  const openLink = (url) => { if (url && window.psx?.openExternal) window.psx.openExternal(url); else if (url) window.open(url, '_blank'); };

  const load = async (s) => {
    const q = String(s ?? sym).toUpperCase().trim();
    if (!q) return;
    setSym(q);
    setState({ loading: true, symbol: q });
    try {
      const res = await getBuzz(q);
      if (res?.ok) setState({ loading: false, symbol: q, investify: res.investify, tradingview: res.tradingview });
      else setState({ loading: false, symbol: q, error: res?.error || 'Could not load.', investify: { posts: [] }, tradingview: { ideas: [] } });
    } catch (e) {
      setState({ loading: false, symbol: q, error: 'Something went wrong.', investify: { posts: [] }, tradingview: { ideas: [] } });
    }
  };

  const inv = state?.investify || { posts: [] };
  const tv = state?.tradingview || { ideas: [] };
  const nothing = state && !state.loading && !inv.posts.length && !tv.ideas.length;

  return (
    <div className="buzz">
      <div className="buzz__head">
        <h2>💬 Community Buzz</h2>
        <p className="muted small">Kisi PSX stock pe log kya keh rahe hain — Investify community + TradingView ideas, ek jagah.</p>
      </div>

      <div className="buzz__warn">
        ⚠️ Yeh logon ki <b>unverified raaye</b> hai — <b>signals nahi</b>. Pump/dump ya afwah ho sakti hai. Faisla app ke analysis + apne stop par karo, kisi tip par nahi.
      </div>

      <div className="buzz__search">
        <input
          list="buzz-syms"
          value={sym}
          onChange={(e) => setSym(e.target.value.toUpperCase())}
          onKeyDown={(e) => e.key === 'Enter' && load()}
          placeholder="Symbol likho — e.g. OGDC, ENGROH, SYS, HUBC…"
        />
        <datalist id="buzz-syms">{symbols.map((s) => <option key={s} value={s} />)}</datalist>
        <button className="btn-primary" onClick={() => load()} disabled={state?.loading}>
          {state?.loading ? 'Loading…' : 'Buzz dekho'}
        </button>
      </div>

      {state && !state.loading && (
        <>
          <div className="buzz__meta">
            <span><b>{state.symbol}</b></span>
            <span className="buzz__meta-right">
              <button className="link-btn" onClick={() => onSelect(state.symbol)}>Open {state.symbol} analysis →</button>
            </span>
          </div>

          {nothing && (
            <div className="buzz__empty">
              Is stock par abhi koi public discussion nahi mili (ya source ne apna structure badal diya).
              {(inv.error || tv.error) && <div className="muted small" style={{ marginTop: 6 }}>{inv.error || tv.error}</div>}
              <div className="muted small" style={{ marginTop: 6 }}>Kisi zyada active stock (ENGROH, OGDC, MCB, SYS) ko try karo.</div>
            </div>
          )}

          {/* --- Investify community (primary) --- */}
          {!!inv.posts.length && (
            <div className="buzz__section">
              <div className="buzz__section-head">
                <span>🟢 Investify Community</span>
                {inv.sourceUrl && <button className="link-btn" onClick={() => openLink(inv.sourceUrl)}>Investify par kholo ↗</button>}
              </div>
              <div className="buzz__list">
                {inv.posts.map((p, i) => (
                  <div key={i} className="buzz-card" onClick={() => openLink(inv.sourceUrl)}>
                    <div className="buzz-card__top">
                      {p.sentiment && <span className={`buzz-bias buzz-bias--${p.sentiment}`}>{p.sentiment === 'bullish' ? '▲ Bullish' : p.sentiment === 'bearish' ? '▼ Bearish' : '— Neutral'}</span>}
                      {p.ticker && <span className="buzz-tkr">{p.ticker}</span>}
                      {p.price && <span className="muted small">Rs {p.price} when posted</span>}
                    </div>
                    <div className="buzz-card__body">{p.body}</div>
                    <div className="buzz-card__foot muted small">
                      {p.author && <span>by {p.author}</span>}
                      {p.time && <span>· {p.time}</span>}
                      <span className="buzz-card__src">· Investify</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* --- TradingView ideas (secondary) --- */}
          {!!tv.ideas.length && (
            <div className="buzz__section">
              <div className="buzz__section-head">
                <span>📈 TradingView Ideas</span>
                {tv.sourceUrl && <button className="link-btn" onClick={() => openLink(tv.sourceUrl)}>TradingView par kholo ↗</button>}
              </div>
              <div className="buzz__list">
                {tv.ideas.map((it) => (
                  <div key={it.url} className="buzz-card" onClick={() => openLink(it.url)}>
                    <div className="buzz-card__top">
                      {it.bias && <span className={`buzz-bias buzz-bias--${it.bias === 'long' ? 'bullish' : 'bearish'}`}>{it.bias === 'long' ? '▲ Long' : '▼ Short'}</span>}
                      <span className="buzz-card__title">{it.title}</span>
                    </div>
                    {it.snippet && <div className="buzz-card__body">{it.snippet}</div>}
                    <div className="buzz-card__foot muted small">
                      {it.author && <span>by {it.author}</span>}
                      {it.ms && <span>· {new Date(it.ms).toLocaleDateString()}</span>}
                      <span className="buzz-card__src">· TradingView ↗</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {!state && (
        <div className="buzz__hint muted">Upar koi symbol daal kar "Buzz dekho" dabao. Investify ki live discussion + TradingView ideas dono dikhenge.</div>
      )}
    </div>
  );
}
