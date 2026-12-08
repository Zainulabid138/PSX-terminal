/**
 * paperStats.js
 * -------------
 * Makes the paper result HONEST and PROFESSIONAL:
 *   1. Real-world frictions — slippage + brokerage + PSX/CDC/SECP fees + CGT —
 *      so paper P/L reflects what a real account would actually net, not a
 *      fantasy "fill at last price, zero cost" number.
 *   2. Professional stats — expectancy, profit factor, payoff, max drawdown,
 *      average win/loss, and an equity curve — the numbers that actually tell
 *      you whether an edge exists.
 *
 * Pure (no React) → unit-testable with node. These are approximations of PSX
 * retail costs, clearly labelled — never presented as exact.
 */

// Approximate PSX retail frictions (per side unless noted). Conservative.
export const COSTS = {
  slippage: 0.0015,   // 0.15% — buys fill a touch higher, sells a touch lower
  commission: 0.0015, // 0.15% per side — typical retail brokerage
  fees: 0.0005,       // 0.05% per side — PSX + CDC + SECP + SST, bundled
  cgt: 0.15,          // 15% on a realized GAIN (loss trades pay none)
};

export const RISK_PER_TRADE = 0.01;   // risk 1% of equity per trade
export const MAX_POS_FRACTION = 0.35; // never put more than 35% of equity in one name

export const entryFill = (price) => price * (1 + COSTS.slippage);
export const exitFill = (price) => price * (1 - COSTS.slippage);
export const sideCost = (value) => value * (COSTS.commission + COSTS.fees);

/**
 * Net P/L for a completed round trip, given the already-slipped fills.
 *  @param entryF  actual (slipped) entry fill price
 *  @param exitF   actual (slipped) exit fill price
 *  @param qty     shares
 *  @param buyCost the side-cost already paid at entry (so we don't recompute it)
 */
export function netPL(entryF, exitF, qty, buyCost) {
  const buyValue = entryF * qty;
  const sellValue = exitF * qty;
  const bCost = buyCost != null ? buyCost : sideCost(buyValue);
  const sCost = sideCost(sellValue);
  const grossGain = sellValue - buyValue;
  const cgt = grossGain > 0 ? grossGain * COSTS.cgt : 0;
  const pl = grossGain - bCost - sCost - cgt;
  const proceeds = sellValue - sCost - cgt; // cash returned to the account
  return { pl, proceeds, sellCost: sCost, cgt, grossGain };
}

/**
 * Costs-aware risk:reward for a planned trade. A "1.5:1" gross setup is worth
 * less once brokerage/fees/slippage (~0.7% round trip) and 15% CGT on the gain
 * are taken out — this returns both the gross and the HONEST net R:R so a trade
 * that only looks good before costs can be flagged.
 *  @param {{buy:number, stop:number, target:number}} lv
 */
export function netRiskReward({ buy, stop, target }) {
  if (buy == null || stop == null || target == null || buy <= 0) return null;
  const grossRewardPct = (target - buy) / buy;
  const grossRiskPct = (buy - stop) / buy;
  if (!(grossRiskPct > 0) || !(grossRewardPct > 0)) return null;
  const friction = COSTS.commission + COSTS.fees + COSTS.slippage; // ~ one-way; applied both legs below
  // Reward: taxed on the gain, and both legs pay friction. Risk: a stop-out also
  // pays friction, so the effective loss is a touch bigger.
  const netRewardPct = grossRewardPct * (1 - COSTS.cgt) - 2 * friction;
  const netRiskPct = grossRiskPct + 2 * friction;
  const grossRR = grossRewardPct / grossRiskPct;
  const netRR = netRewardPct > 0 ? netRewardPct / netRiskPct : (netRewardPct / netRiskPct); // can go ≤0
  return { grossRR, netRR, netRewardPct, netRiskPct };
}

/** Full performance stats from the closed-trade list (newest-first). */
export function tradeStats(closed, startCapital = 0, liveEquity = null) {
  const c = (Array.isArray(closed) ? closed : []).filter((t) => t && typeof t.pl === 'number');
  const n = c.length;
  const wins = c.filter((t) => t.pl > 0.005);
  const losses = c.filter((t) => t.pl < -0.005);
  const flats = n - wins.length - losses.length;
  const grossProfit = wins.reduce((s, t) => s + t.pl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pl, 0));
  const net = c.reduce((s, t) => s + t.pl, 0);
  const winRate = n ? wins.length / n : 0;
  const avgWin = wins.length ? grossProfit / wins.length : 0;
  const avgLoss = losses.length ? grossLoss / losses.length : 0;
  const expectancy = n ? net / n : 0;               // average Rs per trade (THE number)
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? Infinity : 0);
  const payoff = avgLoss > 0 ? avgWin / avgLoss : 0; // realized reward : risk

  // Equity curve (chronological — closed is newest-first, so reverse).
  const chron = [...c].reverse();
  const curve = [];
  let eq = startCapital;
  curve.push({ t: chron.length ? (chron[0].openedAt || chron[0].exitAt) : Date.now(), eq });
  for (const t of chron) { eq += t.pl; curve.push({ t: t.exitAt, eq }); }
  if (liveEquity != null) curve.push({ t: Date.now(), eq: liveEquity });

  // Max drawdown from peak equity.
  let peak = -Infinity, maxDD = 0, maxDDpct = 0;
  for (const pt of curve) {
    if (pt.eq > peak) peak = pt.eq;
    const dd = peak - pt.eq;
    if (dd > maxDD) { maxDD = dd; maxDDpct = peak > 0 ? (dd / peak) * 100 : 0; }
  }

  return {
    n, wins: wins.length, losses: losses.length, flats, winRate,
    grossProfit, grossLoss, net, avgWin, avgLoss,
    expectancy, profitFactor, payoff, maxDD, maxDDpct, curve,
  };
}
