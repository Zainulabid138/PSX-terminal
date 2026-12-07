import React, { useEffect, useState, useCallback, useMemo } from 'react';
import { useMarket } from '../store/MarketContext.jsx';
import { Spinner, Empty } from './common.jsx';
import { classifyFiling } from '../lib/newsSentiment.js';

/**
 * News — official PSX company announcements, now classified by keyword into
 * positive / negative / neutral (dividend, expansion, profit up vs loss, rights
 * issue, resignation…). Real filings only; classification is approximate (from
 * the title) — open the PDF for detail. Tap a positive-news symbol to open the
 * stock and see whether its chart supports a buy (engine levels + verdict).
 */
const TONE_FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'pos', label: '📈 Good news' },
  { id: 'neg', label: '⚠ Bad news' },
];

export default function News({ onSelect }) {
  const { getAnnouncements } = useMarket();
  const [items, setItems] = useState([]);
  const [status, setStatus] = useState('loading');
  const [error, setError] = useState('');
  const [offset, setOffset] = useState(0);
  const [filter, setFilter] = useState('');
  const [tone, setTone] = useState('all');
  const [updatedAt, setUpdatedAt] = useState(null);
  const COUNT = 30;

  const load = useCallback(async (off, quiet = false) => {
    if (!quiet) setStatus('loading');
    const res = await getAnnouncements({ type: 'C', count: COUNT, offset: off });
    if (res.ok) {
      setItems(res.data.items);
      setStatus(res.data.items.length ? 'ready' : 'empty');
      setUpdatedAt(Date.now());
    } else if (!quiet) {
      setError(res.error || 'Data unavailable from source.');
      setStatus('error');
    }
  }, [getAnnouncements]);

  useEffect(() => { load(offset); }, [load, offset]);

  // REAL-TIME: on the newest page, quietly re-fetch every 60s so fresh filings
  // appear without a manual reload (no spinner flash — it's a quiet refresh).
  useEffect(() => {
    if (offset !== 0) return undefined;
    const id = setInterval(() => load(0, true), 60 * 1000);
    return () => clearInterval(id);
  }, [offset, load]);

  const updatedStr = updatedAt ? new Date(updatedAt).toLocaleTimeString('en-PK', { hour12: true }) : null;

  const classified = useMemo(() => items.map((it) => ({ ...it, news: classifyFiling(it.title) })), [items]);
  const posCount = classified.filter((i) => i.news.tone === 'pos').length;
  const negCount = classified.filter((i) => i.news.tone === 'neg').length;

  const shown = classified.filter((i) => {
    if (tone !== 'all' && i.news.tone !== tone) return false;
    if (filter) {
      const f = filter.toUpperCase();
      if (!(i.symbol || '').toUpperCase().includes(f) && !(i.title || '').toUpperCase().includes(f)) return false;
    }
    return true;
  });

  return (
    <div className="news">
      <div className="news__bar">
        <input className="news__search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Search by symbol or keyword…" />
        <button className="news__refresh" onClick={() => load(offset)} disabled={status === 'loading'} title="Refresh now">
          {status === 'loading' ? '…' : '↻'}{updatedStr ? ` ${updatedStr}` : ''}
        </button>
        <div className="news__tones">
          {TONE_FILTERS.map((t) => (
            <button key={t.id} className={tone === t.id ? 'active' : ''} onClick={() => setTone(t.id)}>
              {t.label}{t.id === 'pos' && posCount ? ` (${posCount})` : t.id === 'neg' && negCount ? ` (${negCount})` : ''}
            </button>
          ))}
        </div>
        <div className="news__page">
          <button disabled={offset === 0 || status === 'loading'} onClick={() => setOffset(Math.max(0, offset - COUNT))}>← Newer</button>
          <span className="muted">rows {offset + 1}–{offset + COUNT}</span>
          <button disabled={status === 'loading'} onClick={() => setOffset(offset + COUNT)}>Older →</button>
        </div>
      </div>
      <div className="news__note">{offset === 0 ? <span className="news__live">● LIVE · auto-refreshes every 60s</span> : null} Official PSX filings (source: dps.psx.com.pk), auto-tagged good/bad/neutral by keyword — approximate, open the PDF for detail. <b>Tap a 📈 positive-news symbol</b> to see if its chart supports a buy (levels + verdict in the stock view). Good news rarely reverses a down-trend on its own.</div>

      {status === 'loading' && <Spinner label="Loading announcements…" />}
      {status === 'error' && <Empty>Data unavailable from source: {error}</Empty>}
      {status === 'empty' && <Empty>No announcements returned from source.</Empty>}
      {status === 'ready' && (
        <div className="card">
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th className="left">Date</th><th className="left">Time</th><th className="left">Symbol</th>
                  <th className="left">Company</th><th className="left">Title</th><th className="left">News</th><th className="left">Document</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((it, i) => (
                  <tr key={i} className={it.news.tone !== 'neutral' ? `news-row--${it.news.tone}` : ''}>
                    <td className="left muted">{it.date || '—'}</td>
                    <td className="left muted">{it.time || '—'}</td>
                    <td className="left bold link" onClick={() => it.symbol && onSelect(it.symbol)}>{it.symbol || '—'}</td>
                    <td className="left muted ellipsis">{it.name || '—'}</td>
                    <td className="left">{it.title || '—'}</td>
                    <td className="left">{it.news.tone !== 'neutral' ? <span className={`news-tag news-tag--${it.news.tone}`}>{it.news.label}</span> : <span className="muted">·</span>}</td>
                    <td className="left">{it.pdfUrl ? <a href={it.pdfUrl} target="_blank" rel="noreferrer" className="link-btn">PDF ↗</a> : <span className="muted">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!shown.length && <Empty>No rows match the filter.</Empty>}
          </div>
        </div>
      )}
    </div>
  );
}
