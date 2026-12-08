/**
 * autoCoach.js
 * ------------
 * The app's SELF-CORRECTION layer — so it improves on its own instead of needing
 * a human to re-tune it after every bad day. It reads the paper bot's OWN closed
 * trades and returns a disciplined "stance": how strict to be right now.
 *
 * This is NOT magic "AI training" and it does NOT promise profit. It is a bounded,
 * rules-based controller: when recent results are poor it automatically demands
 * MORE confluence, trades FEWER times a day, sticks to BLUE-CHIPS, and buys
 * closer to value; when results are healthy it relaxes to normal discipline. It
 * also explains WHY in plain words, so the trader can see it self-correcting.
 *
 * Every adjustment is clamped to safe bounds — it can get stricter or looser
 * within a fixed range, it can never spiral into something reckless.
 *
 * Pure function (no React) → unit-testable with node.
 */

const RECENT_N = 20;        // how many most-recent trades define "recent form"
const MIN_SAMPLE = 8;       // need at least this many before reacting to win-rate
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * @param {Array} closed  paper.closed (newest first — it is built with unshift)
 * @param {object} opts   { now }
 * @returns {{ strictness, minConfs, maxEntriesPerDay, chaseCap, tier1Only, stats, reason }}
 */
export function coachProfile(closed, opts = {}) {
  const now = opts.now || Date.now();
  const trades = (Array.isArray(closed) ? closed : []).filter((t) => t && typeof t.pl === 'number');
  const recent = trades.slice(0, RECENT_N);
  const n = recent.length;
  const wins = recent.filter((t) => t.pl > 0.005).length;
  const winRate = n ? wins / n : null;

  const stops = recent.filter((t) => /stop/i.test(t.exitReason || '')).length;
  const hardStopRate = n ? stops / n : 0;

  const week = trades.filter((t) => (t.exitAt || 0) >= now - WEEK_MS);
  const weekPL = week.reduce((s, t) => s + t.pl, 0);

  // --- Defaults: normal discipline ---
  let strictness = 'normal';
  let minConfs = 2;            // confirmations required beyond up-trend + value
  let maxEntriesPerDay = 3;
  let chaseCap = 1.005;        // reject entries > this × VWAP (0.5% above value)
  let tier1Only = false;       // false = blue-chip + mid; true = blue-chip only
  const reasons = [];

  if (n >= MIN_SAMPLE && winRate != null && winRate < 0.35) {
    // Poor form → clamp down hard (but within bounds).
    strictness = 'tight';
    minConfs = 3; maxEntriesPerDay = 2; chaseCap = 1.003; tier1Only = true;
    reasons.push(`recent form weak — last ${n} trades only ${Math.round(winRate * 100)}% wins → tightening: 3+ confirmations, blue-chips only, max 2 trades/day, buy nearer value`);
  } else if (n >= MIN_SAMPLE && winRate != null && winRate >= 0.5) {
    // Healthy form → normal, slightly more room.
    strictness = 'relaxed';
    minConfs = 2; maxEntriesPerDay = 4; chaseCap = 1.005; tier1Only = false;
    reasons.push(`recent form healthy — last ${n} trades ${Math.round(winRate * 100)}% wins → normal discipline`);
  } else {
    reasons.push(n ? `building a track record (${n} trades, ${winRate != null ? Math.round(winRate * 100) : 0}% wins so far)` : 'no trades yet — starting cautious');
  }

  // Persistent weekly loss → extra caution no matter the short-term win rate.
  if (week.length >= 5 && weekPL < 0) {
    tier1Only = true;
    if (minConfs < 3) minConfs = 3;
    if (strictness === 'relaxed') strictness = 'normal';
    reasons.push(`net negative over 7 days (Rs ${Math.round(weekPL)}) → blue-chips + 3 confirmations until it turns around`);
  }

  // Too many exits are stops → the entries are getting tripped; buy closer to value.
  if (n >= MIN_SAMPLE && hardStopRate >= 0.6) {
    chaseCap = Math.min(chaseCap, 1.003);
    reasons.push(`${Math.round(hardStopRate * 100)}% of recent exits were stops → entering tighter to value`);
  }

  return {
    strictness,
    minConfs,
    maxEntriesPerDay,
    chaseCap,
    tier1Only,
    stats: { n, winRate, weekPL, weekTrades: week.length, hardStopRate },
    reason: reasons.join(' · '),
  };
}
