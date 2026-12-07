/**
 * tiers.js
 * --------
 * Classify a PSX stock into a liquidity/quality TIER from REAL market-watch
 * fields only (price, turnover, index membership). No fabrication.
 *
 *   Tier 1 — Blue Chip     : KSE-100 / KSE-30 / KMI-30 member, or very deep
 *                            turnover at a real price. The UBL / ENGRO / HUBC type.
 *   Tier 2 — Mid-Cap       : liquid enough to trade, not an index blue-chip.
 *   Tier 3 — Penny / Spec. : sub-Rs 10, thin turnover, or a debt instrument.
 *                            Choppy / manipulated — kept SEPARATE and flagged
 *                            HIGH RISK so it never pollutes the real picks.
 *
 * This is the separation the trader asked for: blue / mid / penny kept apart.
 */

const BLUE_INDEXES = ['KSE100', 'KSE30', 'KMI30'];

// Thresholds (PKR). Turnover = shares traded today × price.
const PENNY_PRICE = 10;          // below this = penny
const THIN_TURNOVER = 5e6;       // < Rs 5M/day traded = too thin to trust
const BLUE_TURNOVER = 150e6;     // ≥ Rs 150M/day = deep blue-chip liquidity
const BLUE_MIN_PRICE = 30;

export function classifyTier(row) {
  if (!row || row.current == null) return null;
  const price = row.current;
  const turnover = (row.volume || 0) * price;
  const idx = Array.isArray(row.listedIn) ? row.listedIn : [];
  const inBlueIndex = idx.some((x) => BLUE_INDEXES.includes(x));

  // Tier 3 — penny / speculative / illiquid (checked first so a cheap index
  // name still counts as what it is: a penny stock).
  if (row.isDebt || price < PENNY_PRICE || turnover < THIN_TURNOVER) {
    return { tier: 3, key: 'penny', label: 'Penny / Speculative', risk: 'high', turnover };
  }
  // Tier 1 — blue chip.
  if (inBlueIndex || (turnover >= BLUE_TURNOVER && price >= BLUE_MIN_PRICE)) {
    return { tier: 1, key: 'blue', label: 'Blue Chip', risk: 'low', turnover };
  }
  // Tier 2 — mid cap.
  return { tier: 2, key: 'mid', label: 'Mid-Cap', risk: 'medium', turnover };
}

export const TIER_META = {
  blue:  { key: 'blue',  tier: 1, label: 'Blue Chip',          emoji: '🟦', risk: 'low',    note: 'Index names, deep liquidity — safest to trade with real size.' },
  mid:   { key: 'mid',   tier: 2, label: 'Mid-Cap',            emoji: '🟨', risk: 'medium', note: 'Tradeable liquidity, more movement — size down a little.' },
  penny: { key: 'penny', tier: 3, label: 'Penny / Speculative', emoji: '🟥', risk: 'high',   note: '⚠️ Thin / choppy / easily manipulated. High risk — small size only, these are kept separate on purpose.' },
};
