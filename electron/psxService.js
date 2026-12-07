'use strict';

/**
 * psxService.js
 * -------------
 * All communication with the Pakistan Stock Exchange (PSX) public data portal
 * (https://dps.psx.com.pk) lives here. This module runs inside the Electron
 * MAIN process (Node.js), which means it is free of browser CORS restrictions.
 *
 * Endpoints used (all return REAL exchange data):
 *   - GET /symbols                       -> master list: symbol, name, sectorName, isETF, isDebt
 *   - GET /market-watch                  -> live snapshot table for every listed symbol (HTML)
 *   - GET /timeseries/eod/{SYMBOL}       -> end-of-day series: [ts, close, volume, prevClose]
 *   - GET /timeseries/int/{SYMBOL}       -> intraday ticks:    [ts, price, volume]
 *
 * STRICT RULE: This module never fabricates data. If the source does not
 * provide a value, the value is returned as null and the UI shows
 * "Data unavailable from source." We never estimate or guess missing values.
 */

const cheerio = require('cheerio');

const BASE = 'https://dps.psx.com.pk';

// A browser-like User-Agent reduces the chance of the portal rejecting requests.
const BASE_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
};

const REQUEST_TIMEOUT_MS = 20000;

// ---------------------------------------------------------------------------
// Anti-scrape access token (X-Req-Id)
// ---------------------------------------------------------------------------
// Since late 2026 the PSX data portal guards ALL its data endpoints
// (/market-watch, /symbols, /timeseries/*, /company/payouts, /announcements)
// with a per-session token embedded in every HTML page as `window.__ps._k`,
// which the site's own jQuery sends back on each AJAX request via the
// `X-Req-Id` header. Requests WITHOUT it get 403 (or 404). So we fetch the
// homepage once, scrape the token, cache it, attach it to every request, and
// refresh it on expiry or a 403. This is the sole reason data "stopped working".
let _token = null;
let _tokenAt = 0;
const TOKEN_TTL_MS = 15 * 60 * 1000;

async function fetchRaw(url, { method = 'GET', headers = {}, body = null } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { method, headers: { ...BASE_HEADERS, ...headers }, body, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function getToken(force = false) {
  if (!force && _token && Date.now() - _tokenAt < TOKEN_TTL_MS) return _token;
  const res = await fetchRaw(`${BASE}/`, { headers: { Accept: 'text/html,*/*' } });
  const html = await res.text();
  const m = html.match(/"_k"\s*:\s*"([A-Za-z0-9_-]+)"/);
  if (!m) throw new Error('Unable to obtain PSX access token from source.');
  _token = m[1];
  _tokenAt = Date.now();
  return _token;
}

/**
 * Core PSX request. Attaches the required X-Req-Id token + XHR headers; on a
 * 403/401 (expired/invalid token) it refreshes the token once and retries.
 * Returns the raw text body. Throws on network failure or non-2xx so callers
 * surface "Data unavailable from source." rather than inventing data.
 */
async function psxRequest(url, { method = 'GET', body = null, referer = `${BASE}/`, json = false } = {}) {
  const run = async (token) => {
    const headers = {
      Accept: json ? 'application/json, text/javascript, */*; q=0.01' : 'text/html,application/json,*/*',
      'X-Requested-With': 'XMLHttpRequest',
      'X-Req-Id': token,
      Referer: referer,
    };
    if (method === 'POST') headers['Content-Type'] = 'application/x-www-form-urlencoded';
    return fetchRaw(url, { method, headers, body });
  };
  let res = await run(await getToken());
  if (res.status === 403 || res.status === 401) {
    res = await run(await getToken(true)); // token likely expired → refresh once + retry
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

/**
 * GET a URL as text (token-authenticated). Kept as `fetchText` because the rest
 * of this module calls it for the HTML/JSON GET endpoints.
 */
async function fetchText(url) {
  return psxRequest(url);
}

/** Parse a number that may contain thousands separators; return null if not parseable. */
function num(value) {
  if (value === null || value === undefined) return null;
  const cleaned = String(value).replace(/,/g, '').trim();
  if (cleaned === '' || cleaned === '-') return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------------------
// Symbols master list (company names + real sector names)
// ---------------------------------------------------------------------------

let _symbolsCache = null;
let _symbolsFetchedAt = 0;
const SYMBOLS_TTL_MS = 6 * 60 * 60 * 1000; // refresh master list at most every 6 hours

/**
 * Returns a Map: SYMBOL -> { name, sectorName, isETF, isDebt }.
 * Cached because the listing rarely changes intraday.
 */
async function getSymbols() {
  const now = Date.now();
  if (_symbolsCache && now - _symbolsFetchedAt < SYMBOLS_TTL_MS) {
    return _symbolsCache;
  }
  const body = await fetchText(`${BASE}/symbols`);
  let arr;
  try {
    arr = JSON.parse(body);
  } catch (e) {
    throw new Error('Unable to parse symbols list from source.');
  }
  const map = new Map();
  for (const item of arr) {
    if (!item || !item.symbol) continue;
    map.set(item.symbol, {
      name: item.name || null,
      sectorName: item.sectorName || null,
      isETF: !!item.isETF,
      isDebt: !!item.isDebt,
    });
  }
  _symbolsCache = map;
  _symbolsFetchedAt = now;
  return map;
}

// ---------------------------------------------------------------------------
// Market watch (live snapshot for every listed symbol)
// ---------------------------------------------------------------------------

/**
 * Fetches and parses the market-watch table.
 * Each row carries today's OHLC, the last day's close (LDCP), current price,
 * absolute & percentage change, and volume — all sourced directly from PSX.
 *
 * Company name and sector name are joined in from the /symbols master list.
 * Equities only (debt instruments / TFCs are filtered out for the equity view).
 */
async function getMarketWatch() {
  const [html, symbols] = await Promise.all([
    fetchText(`${BASE}/market-watch`),
    getSymbols().catch(() => new Map()), // degrade gracefully: still return price data
  ]);

  const $ = cheerio.load(html);
  const rows = [];

  $('tbody.tbl__body tr').each((_, tr) => {
    const $tds = $(tr).find('td');
    if ($tds.length < 11) return;

    const $symCell = $($tds[0]);
    const symbol = ($symCell.find('a.tbl__symbol strong').text() || $symCell.attr('data-order') || '')
      .trim();
    if (!symbol) return;

    const titleAttr = $symCell.find('a.tbl__symbol').attr('data-title');
    const sectorCode = $($tds[1]).text().trim() || null;
    const listedIn = ($($tds[2]).text().trim() || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const meta = symbols.get(symbol) || {};

    rows.push({
      symbol,
      name: meta.name || titleAttr || null,
      sectorName: meta.sectorName || null,
      sectorCode,
      isETF: !!meta.isETF,
      isDebt: !!meta.isDebt,
      listedIn,
      ldcp: num($($tds[3]).attr('data-order') ?? $($tds[3]).text()),
      open: num($($tds[4]).attr('data-order') ?? $($tds[4]).text()),
      high: num($($tds[5]).attr('data-order') ?? $($tds[5]).text()),
      low: num($($tds[6]).attr('data-order') ?? $($tds[6]).text()),
      current: num($($tds[7]).attr('data-order') ?? $($tds[7]).text()),
      change: num($($tds[8]).attr('data-order') ?? $($tds[8]).text()),
      changePct: num($($tds[9]).attr('data-order') ?? $($tds[9]).text()),
      volume: num($($tds[10]).attr('data-order') ?? $($tds[10]).text()),
    });
  });

  return {
    fetchedAt: Date.now(),
    count: rows.length,
    rows,
  };
}

// ---------------------------------------------------------------------------
// Time series (EOD + intraday)
// ---------------------------------------------------------------------------

/**
 * End-of-day history for a symbol.
 * Source rows are [unixSeconds, close, volume, prevClose] (most-recent first).
 * Returned ascending by time. close & volume are the reliable fields and are
 * sufficient for trend/momentum/volume indicators. The source does not provide
 * historical OHLC, so open/high/low are intentionally absent (never invented).
 */
async function getEod(symbol) {
  const body = await fetchText(`${BASE}/timeseries/eod/${encodeURIComponent(symbol)}`);
  const json = JSON.parse(body);
  if (!json || json.status !== 1 || !Array.isArray(json.data)) {
    throw new Error(`No EOD data from source for ${symbol}.`);
  }
  const series = json.data
    .map((r) => ({
      time: r[0],
      close: num(r[1]),
      volume: num(r[2]),
      prevClose: num(r[3]),
    }))
    .filter((p) => p.close !== null)
    .sort((a, b) => a.time - b.time);
  return series;
}

/**
 * Intraday tick series for a symbol: [unixSeconds, price, volume].
 * Returned ascending by time. Used for the intraday price chart and VWAP.
 */
async function getIntraday(symbol) {
  const body = await fetchText(`${BASE}/timeseries/int/${encodeURIComponent(symbol)}`);
  const json = JSON.parse(body);
  if (!json || json.status !== 1 || !Array.isArray(json.data)) {
    throw new Error(`No intraday data from source for ${symbol}.`);
  }
  return json.data
    .map((r) => ({ time: r[0], price: num(r[1]), volume: num(r[2]) }))
    .filter((p) => p.price !== null)
    .sort((a, b) => a.time - b.time);
}

// ---------------------------------------------------------------------------
// Company announcements (official PSX filings — factual headlines only)
// ---------------------------------------------------------------------------

/**
 * Fetch official PSX company announcements via the portal's POST endpoint.
 * Returns an array of { date, time, symbol, name, title, pdfUrl } — REAL
 * filings only. We never summarise or invent content; we surface the official
 * title and a link to the official PDF document.
 *
 * @param {object} opts
 *   - type:  'C' company, 'P' PSX, etc. (defaults to company announcements)
 *   - count: rows to return
 *   - offset: paging offset
 *   - symbol: optional symbol filter
 */
async function getAnnouncements({ type = 'C', count = 25, offset = 0, symbol = '', page = '' } = {}) {
  // page='' returns the FULL company announcement stream (board meetings,
  // results, dividends, disclosures). page='cbs' would return only Corporate
  // Briefing Sessions.
  const body = new URLSearchParams({
    type, symbol: symbol || '', query: '', count: String(count), offset: String(offset),
    date_from: '', date_to: '', page,
  }).toString();

  const html = await psxRequest(`${BASE}/announcements`, { method: 'POST', body, referer: `${BASE}/` });

  const $ = cheerio.load(html);
  const items = [];
  $('#announcementsTable tbody.tbl__body tr, table.tbl tbody.tbl__body tr').each((_, tr) => {
    const $tds = $(tr).find('td');
    if ($tds.length < 5) return;
    const sym = $($tds[2]).find('strong').first().text().trim() || $($tds[2]).text().trim();
    const name = $($tds[3]).find('strong').first().text().trim() || $($tds[3]).text().trim();
    const title = $($tds[4]).text().trim();
    let pdfUrl = null;
    $($tds[5]).find('a').each((__, a) => {
      const href = $(a).attr('href') || '';
      if (href.toLowerCase().endsWith('.pdf')) pdfUrl = href.startsWith('http') ? href : `${BASE}${href}`;
    });
    if (!title && !sym) return;
    items.push({
      date: $($tds[0]).text().trim() || null,
      time: $($tds[1]).text().trim() || null,
      symbol: sym || null,
      name: name || null,
      title: title || null,
      pdfUrl,
    });
  });
  return { fetchedAt: Date.now(), count: items.length, items };
}

/**
 * Structured payouts (dividends / bonus / rights) for a symbol, from the PSX
 * portal's POST /company/payouts. Returns real dividend %, type, and the
 * book-closure date range — so eligibility can be computed without PDFs.
 */
async function getPayouts(symbol) {
  const body = new URLSearchParams({ symbol }).toString();
  const html = await psxRequest(`${BASE}/company/payouts`, { method: 'POST', body, referer: `${BASE}/company/${symbol}` });
  const $ = cheerio.load(html);
  const items = [];
  $('table.tbl tbody.tbl__body tr, table.tbl tr').each((_, tr) => {
    const $tds = $(tr).find('td');
    if ($tds.length < 4) return;
    const date = $($tds[0]).text().trim();
    const details = $($tds[2]).text().trim();     // e.g. "15%(ii) (D)"
    const bookClosure = $($tds[3]).text().trim();  // e.g. "27/07/2026  - 29/07/2026"
    if (!date && !details) return;
    items.push({ date, details, bookClosure });
  });
  return { symbol, items };
}

/**
 * Company FUNDAMENTALS for a symbol, scraped from the PSX portal company page
 * (/company/{SYM}) — the SAME source (and token) the rest of the app already
 * uses. Returns ONLY what PSX actually publishes in the page's Equity Profile:
 * P/E (TTM), market cap, shares, free float, face value, 52-week range, 1-year
 * change. Anything PSX doesn't show (EPS per period beyond TTM, ROE, book value)
 * is simply absent — never estimated. Cached 6h (fundamentals move slowly).
 *
 * Parsing is DOM-based (each stat is `.stats_item > .stats_label + .stats_value`),
 * NOT text-glued regex — so "5.67" can't fuse with the next stat's "1-Year".
 */
const FUND_TTL_MS = 6 * 60 * 60 * 1000;
const _fundCache = new Map(); // SYM -> { at, data }

function fundNum(s) {
  if (s == null) return null;
  const n = parseFloat(String(s).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

async function getFundamentals(symbol) {
  const sym = String(symbol || '').toUpperCase();
  if (!sym) return { ok: false, symbol: sym, error: 'No symbol.' };
  const hit = _fundCache.get(sym);
  if (hit && Date.now() - hit.at < FUND_TTL_MS) return hit.data;

  let html;
  try {
    html = await psxRequest(`${BASE}/company/${encodeURIComponent(sym)}`, { referer: `${BASE}/` });
  } catch (e) {
    return { ok: false, symbol: sym, error: 'Data unavailable from source.' };
  }
  const $ = cheerio.load(html);
  const items = [];
  $('.stats_item').each((_, el) => {
    const label = $(el).find('.stats_label').text().replace(/\s+/g, ' ').trim();
    const value = $(el).find('.stats_value').first().text().replace(/\s+/g, ' ').trim();
    if (label) items.push({ label, value });
  });
  const pick = (re) => { const it = items.find((x) => re.test(x.label)); return it ? it.value : null; };
  const pickAll = (re) => items.filter((x) => re.test(x.label)).map((x) => x.value);

  const pe = fundNum(pick(/^P\/E Ratio/i));
  const oneYearChangePct = fundNum(pick(/^1-?Year Change/i));
  const marketCap000 = fundNum(pick(/^Market Cap/i));
  const marketCap = marketCap000 != null ? marketCap000 * 1000 : null;
  const shares = fundNum(pick(/^Shares$/i));
  const faceValue = fundNum(pick(/^Face Value/i));
  const ffAll = pickAll(/^Free Float/i);
  const freeFloat = fundNum(ffAll[0]);
  const freeFloatPct = fundNum(ffAll.find((v) => /%/.test(v)) ?? ffAll[1]);

  // 52-week range — read the "low — high" text from the 52-WEEK stats_item
  // itself (there are OTHER .numRange widgets on the page — e.g. the day range —
  // so a blind .numRange.first() grabs the wrong one). Fall back to the range
  // widget scoped INSIDE the 52-week item only.
  let lo52 = null, hi52 = null;
  const rng = pick(/52-?WEEK RANGE/i);
  const m = rng && rng.match(/([\d.,]+)\s*[—–-]\s*([\d.,]+)/);
  if (m) { lo52 = fundNum(m[1]); hi52 = fundNum(m[2]); }
  if (lo52 == null || hi52 == null) {
    const nr = $('.stats_item').filter((_, el) => /52-?WEEK/i.test($(el).find('.stats_label').text())).find('.numRange').first();
    if (nr.length) { lo52 = fundNum(nr.attr('data-low')); hi52 = fundNum(nr.attr('data-high')); }
  }

  const data = {
    ok: true, symbol: sym, pe, marketCap, shares, faceValue,
    freeFloat, freeFloatPct, lo52, hi52, oneYearChangePct,
    source: `${BASE}/company/${sym}`, fetchedAt: Date.now(),
  };
  _fundCache.set(sym, { at: Date.now(), data });
  return data;
}

// ---------------------------------------------------------------------------
// Community Buzz — public TradingView ideas for a PSX symbol (VIEW-ONLY)
// ---------------------------------------------------------------------------
// Scrapes the public ideas page https://www.tradingview.com/symbols/PSX-{SYM}/ideas/.
// These are OTHER PEOPLE'S unverified opinions, NOT signals — the UI labels them
// loudly. Honesty rule still applies: if nothing parses, we return [] and the UI
// shows "No public ideas found" — we never fabricate discussion.
//
// TradingView server-renders idea cards with the long-stable `tv-widget-idea`
// class family. Site markup can change (same risk as the PSX token) — if the
// feed ever goes empty, re-check these selectors against the live page first.
const TV_BASE = 'https://www.tradingview.com';
const TV_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml',
  'Accept-Language': 'en-US,en;q=0.9',
};

function absUrl(href) {
  if (!href) return null;
  if (/^https?:\/\//i.test(href)) return href;
  return TV_BASE + (href.startsWith('/') ? href : '/' + href);
}

async function getTradingViewIdeas(symbol) {
  const sym = String(symbol || '').toUpperCase().trim();
  if (!sym) return { symbol: sym, ideas: [], source: 'tradingview' };
  const url = `${TV_BASE}/symbols/PSX-${encodeURIComponent(sym)}/ideas/`;

  let html;
  try {
    const res = await fetchRaw(url, { headers: TV_HEADERS });
    if (!res.ok) return { symbol: sym, ideas: [], source: 'tradingview', error: `TradingView ${res.status}` };
    html = await res.text();
  } catch (e) {
    return { symbol: sym, ideas: [], source: 'tradingview', error: (e && e.message) || 'Network error reaching TradingView.' };
  }

  const $ = cheerio.load(html);
  const ideas = [];
  const seen = new Set();

  const push = (o) => {
    if (!o || !o.title || !o.url || seen.has(o.url)) return;
    seen.add(o.url);
    ideas.push(o);
  };

  // Primary: the classic server-rendered idea cards.
  $('.tv-widget-idea').each((_, el) => {
    const $el = $(el);
    const $title = $el.find('a.tv-widget-idea__title').first();
    const title = $title.text().trim();
    const href = absUrl($title.attr('href'));
    const snippet = $el.find('.tv-widget-idea__description-row, .tv-widget-idea__description').first().text().trim();
    const author = $el.find('.tv-widget-idea__username, .tv-card-author, a[href^="/u/"]').first().text().trim();
    const authorUrl = absUrl($el.find('a[href^="/u/"]').first().attr('href'));
    const $ts = $el.find('.tv-widget-idea__timestamp, [data-timestamp]').first();
    const tsAttr = $ts.attr('data-timestamp');
    const ms = tsAttr ? Math.round(parseFloat(tsAttr) * 1000) : null;
    const long = $el.find('.tv-widget-idea__label--long, .tv-idea-label--long').length > 0;
    const short = $el.find('.tv-widget-idea__label--short, .tv-idea-label--short').length > 0;
    push({ title, url: href, snippet: snippet || null, author: author || null, authorUrl, ms: ms || null, bias: long ? 'long' : short ? 'short' : null });
  });

  // Fallback: any anchor that points to a TradingView chart idea (/chart/{SYM}/...).
  if (!ideas.length) {
    $(`a[href*="/chart/${sym}/"]`).each((_, el) => {
      const $a = $(el);
      const title = $a.text().trim();
      if (title.length < 6) return; // skip image/icon links
      push({ title, url: absUrl($a.attr('href')), snippet: null, author: null, authorUrl: null, ms: null, bias: null });
    });
  }

  return { symbol: sym, ideas: ideas.slice(0, 25), source: 'tradingview', sourceUrl: url };
}

// ---------------------------------------------------------------------------
// Community Buzz — Investify.pk PSX discussion (VIEW-ONLY, primary source)
// ---------------------------------------------------------------------------
// Investify.pk hosts a moderated PSX community. Pages are server-rendered and
// public (no login): /community (full feed) and /company/{SYM}/discussion
// (per-stock thread). Posts carry a ticker, a Bullish/Bearish/Neutral tag, a
// "Rs X when posted" price, author and a relative time.
//
// These are OTHER PEOPLE'S unverified opinions — NOT signals. UI labels them
// loudly. Honesty rule holds: if nothing parses we return [] (never fabricate).
//
// Investify is a Next.js app. We FIRST try the embedded data blob
// (__NEXT_DATA__ / Next flight chunks) and deep-scan it for post objects; if
// that yields nothing we fall back to text-anchored HTML parsing ("when posted"
// + /company/<TICKER>/ links are the stable anchors). If the site's shape ever
// changes and the feed goes empty, re-check these two anchors against the live
// page before assuming the network broke.
const INVESTIFY = 'https://www.investify.pk';
const INVESTIFY_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml',
  'Accept-Language': 'en-US,en;q=0.9',
};

const SENTIMENT_RE = /^(bullish|bearish|neutral)$/i;
function normSentiment(s) {
  if (!s) return null;
  const m = String(s).match(/bullish|bearish|neutral/i);
  return m ? m[0].toLowerCase() : null;
}

// Recursively hunt a parsed JSON tree for objects that look like discussion posts.
function deepFindPosts(node, out, depth = 0) {
  if (!node || depth > 10 || out.length > 200) return;
  if (Array.isArray(node)) { for (const x of node) deepFindPosts(x, out, depth + 1); return; }
  if (typeof node !== 'object') return;
  const keys = Object.keys(node);
  const bodyKey = keys.find((k) => /^(body|text|content|comment|message|description|post)$/i.test(k) && typeof node[k] === 'string' && node[k].trim().length >= 6);
  if (bodyKey) {
    const pickStr = (re) => { const k = keys.find((kk) => re.test(kk) && (typeof node[kk] === 'string' || typeof node[kk] === 'number')); return k != null ? String(node[k]) : null; };
    const ticker = pickStr(/^(symbol|ticker|scrip|stock|company|companycode)$/i);
    const author = pickStr(/^(author|username|user_?name|handle|poster|createdby|name)$/i)
      || (node.user && (node.user.username || node.user.name)) || (node.author && (node.author.username || node.author.name)) || null;
    const sentiment = normSentiment(pickStr(/sentiment|view|bias|stance|tag|label/i));
    if (ticker || sentiment || author) {
      out.push({
        body: node[bodyKey].trim(),
        ticker: ticker ? ticker.toUpperCase().replace(/[^A-Z0-9]/g, '') : null,
        author: author ? String(author) : null,
        sentiment,
        time: pickStr(/time?ago|timeago|ago|created|posted|date|^time$/i),
        price: pickStr(/pricewhenposted|price/i),
      });
    }
  }
  for (const k of keys) deepFindPosts(node[k], out, depth + 1);
}

function postsFromNextData(html) {
  const out = [];
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (m) {
    try { deepFindPosts(JSON.parse(m[1]), out); } catch (_) { /* ignore */ }
  }
  return out;
}

// Fallback: anchor on the "when posted" price chip + /company/<T>/ links.
function postsFromHtml($) {
  const out = [];
  const candidates = $('article, li, [class*="ost" i], [class*="omment" i], [class*="ard" i]');
  candidates.each((_, el) => {
    const $el = $(el);
    const text = $el.text().replace(/\s+/g, ' ').trim();
    if (!/when posted/i.test(text)) return;
    // Avoid huge outer containers: require a single "when posted" occurrence.
    if ((text.match(/when posted/gi) || []).length !== 1) return;
    const tickerA = $el.find('a[href*="/company/"]').first();
    const href = tickerA.attr('href') || '';
    const tkMatch = href.match(/\/company\/([A-Za-z0-9]+)\b/);
    const ticker = tkMatch ? tkMatch[1].toUpperCase() : null;
    // NOTE: cheerio .text() concatenates child elements WITHOUT spaces, so
    // tokens can glue together ("ENGROHBearish") — match without \b and strip
    // the known chips (ticker, sentiment, price, time, actions) from the body.
    const sMatch = text.match(/(bullish|bearish|neutral)/i);
    const pMatch = text.match(/Rs\s*([\d.,]+)\s*when posted/i);
    const timeRe = /\d+\s*(?:sec|min|mins|minute|minutes|hr|hrs|hour|hours|day|days|wk|week|weeks|mo|month|months|yr|year|years)\.?\s*ago|yesterday|just now/i;
    const tMatch = text.match(timeRe);
    let body = text;
    if (ticker) body = body.replace(new RegExp(ticker, 'ig'), ' ');
    body = body
      .replace(/Rs\s*[\d.,]+\s*when posted/ig, ' ')
      .replace(/(bullish|bearish|neutral)/ig, ' ')
      .replace(new RegExp(timeRe.source, 'ig'), ' ')
      .replace(/stock discussion/ig, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      // Trailing action-button cluster ("LikeReply", "Like Reply Share") — case-
      // sensitive & end-anchored so prose like "shareholders" is never touched.
      .replace(/\s*(?:Like|Reply|Share|Report|Follow|Comment|Save)+\s*$/g, '')
      .trim();
    if (body.length < 4) return;
    if (body.length > 400) body = body.slice(0, 400) + '…';
    out.push({
      body, ticker,
      author: null,
      sentiment: sMatch ? sMatch[1].toLowerCase() : null,
      time: tMatch ? tMatch[0] : null,
      price: pMatch ? pMatch[1] : null,
    });
  });
  return out;
}

async function getInvestifyPosts(symbol) {
  const sym = String(symbol || '').toUpperCase().trim();
  const url = sym ? `${INVESTIFY}/company/${encodeURIComponent(sym)}/discussion` : `${INVESTIFY}/community`;

  let html;
  try {
    const res = await fetchRaw(url, { headers: INVESTIFY_HEADERS });
    if (!res.ok) return { source: 'investify', symbol: sym, posts: [], sourceUrl: url, error: `Investify ${res.status}` };
    html = await res.text();
  } catch (e) {
    return { source: 'investify', symbol: sym, posts: [], sourceUrl: url, error: (e && e.message) || 'Network error reaching Investify.' };
  }

  let posts = postsFromNextData(html);
  if (!posts.length) {
    const $ = cheerio.load(html);
    posts = postsFromHtml($);
  }

  // Dedupe by body text, and (on a per-stock page) prefer that symbol's posts.
  const seen = new Set();
  const clean = [];
  for (const p of posts) {
    const key = (p.body || '').slice(0, 80).toLowerCase();
    if (!p.body || seen.has(key)) continue;
    seen.add(key);
    clean.push({ ...p, ticker: p.ticker || sym || null });
  }
  return { source: 'investify', symbol: sym, posts: clean.slice(0, 30), sourceUrl: url };
}

module.exports = {
  getSymbols,
  getMarketWatch,
  getEod,
  getIntraday,
  getAnnouncements,
  getPayouts,
  getFundamentals,
  getTradingViewIdeas,
  getInvestifyPosts,
};
