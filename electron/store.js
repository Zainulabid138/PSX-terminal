'use strict';

/**
 * store.js
 * --------
 * A tiny, dependency-free JSON persistence layer for user data
 * (watchlist, settings). Stored in Electron's per-user `userData` folder so it
 * survives app restarts. Reads/writes are synchronous and small, which is fine
 * for this volume of data and avoids native-module build friction.
 */

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const FILE = () => path.join(app.getPath('userData'), 'psx-terminal-store.json');

const DEFAULTS = {
  watchlist: [], // array of symbols
  notes: {}, // symbol -> string
  tags: {}, // symbol -> color tag
  alerts: [], // array of alert objects { id, symbol, type, value, note, createdAt, triggeredAt }
  radarLog: [], // rolling history of live-radar momentum alerts (last 4 days)
  journal: [], // user's trade journal (open + closed trades)
  holdings: [], // portfolio holdings { symbol, qty, avgCost, addedAt }
  shortTerm: [], // user's managed short-term trades { id, symbol, qty, entry, stop, targets[], status, ... }
  paper: null, // paper-trading state { startCapital, cash, positions[], closed[], startedAt }
  ohlc: {}, // symbol -> [{ d:'YYYY-MM-DD', o,h,l,c,v }] accumulated daily bars (for ATR/vol; PSX gives no historical OHLC)
  settings: {
    refreshSeconds: 10,
    soundAlerts: true,
    desktopNotifications: true,
    // AI Assistant mode. 'local' = free offline rule-based engine (default).
    // 'claude' = user's own Claude API key (per-message cost, needs internet).
    aiProvider: 'local',
    claudeApiKey: '',
    claudeModel: 'claude-haiku-5-5',
  },
};

function readStore() {
  try {
    const raw = fs.readFileSync(FILE(), 'utf-8');
    const parsed = JSON.parse(raw);
    return { ...DEFAULTS, ...parsed };
  } catch (e) {
    return { ...DEFAULTS };
  }
}

function writeStore(data) {
  try {
    fs.writeFileSync(FILE(), JSON.stringify(data, null, 2), 'utf-8');
    return true;
  } catch (e) {
    return false;
  }
}

function getState() {
  return readStore();
}

function setWatchlist(symbols) {
  const s = readStore();
  s.watchlist = Array.from(new Set(symbols));
  writeStore(s);
  return s.watchlist;
}

function setNote(symbol, note) {
  const s = readStore();
  s.notes[symbol] = note;
  writeStore(s);
  return s.notes;
}

function setSettings(patch) {
  const s = readStore();
  s.settings = { ...s.settings, ...patch };
  writeStore(s);
  return s.settings;
}

function setAlerts(alerts) {
  const s = readStore();
  s.alerts = Array.isArray(alerts) ? alerts : [];
  writeStore(s);
  return s.alerts;
}

function setRadarLog(log) {
  const s = readStore();
  s.radarLog = Array.isArray(log) ? log : [];
  writeStore(s);
  return s.radarLog;
}

function setJournal(journal) {
  const s = readStore();
  s.journal = Array.isArray(journal) ? journal : [];
  writeStore(s);
  return s.journal;
}

function setHoldings(holdings) {
  const s = readStore();
  s.holdings = Array.isArray(holdings) ? holdings : [];
  writeStore(s);
  return s.holdings;
}

function setPaper(paper) {
  const s = readStore();
  s.paper = paper || null;
  writeStore(s);
  return s.paper;
}

function setShortTerm(trades) {
  const s = readStore();
  s.shortTerm = Array.isArray(trades) ? trades : [];
  writeStore(s);
  return s.shortTerm;
}

// Upsert today's OHLC bar for many symbols at once. bars = [{symbol,d,o,h,l,c,v}].
// Keeps the last 300 bars per symbol. Idempotent per day (overwrites today's bar).
function recordOhlc(bars) {
  if (!Array.isArray(bars) || !bars.length) return { saved: 0 };
  const s = readStore();
  if (!s.ohlc || typeof s.ohlc !== 'object') s.ohlc = {};
  let saved = 0;
  for (const b of bars) {
    if (!b || !b.symbol || !b.d || b.c == null) continue;
    const arr = s.ohlc[b.symbol] || [];
    const last = arr[arr.length - 1];
    const bar = { d: b.d, o: b.o ?? null, h: b.h ?? null, l: b.l ?? null, c: b.c, v: b.v ?? null };
    if (last && last.d === b.d) arr[arr.length - 1] = bar; // same day → overwrite
    else arr.push(bar);
    if (arr.length > 300) arr.splice(0, arr.length - 300);
    s.ohlc[b.symbol] = arr;
    saved++;
  }
  writeStore(s);
  return { saved };
}

module.exports = { getState, setWatchlist, setNote, setSettings, setAlerts, setRadarLog, setJournal, setHoldings, setPaper, setShortTerm, recordOhlc };
