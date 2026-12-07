/**
 * newsSentiment.js
 * ----------------
 * A fundamentals-lite read of a stock's REAL recent PSX filings. We never
 * invent news — we classify the official filing TITLES by keyword into
 * positive / negative / neutral (e.g. a new plant, a dividend or a won contract
 * is a tailwind; a loss, a rights issue or a default is a headwind), then give
 * an overall news lean and — combined with the technical trend — a plain verdict.
 *
 * Honest limits: keyword classification is approximate (no true language model),
 * and PSX filing titles are terse. Always open the official PDF for the detail.
 */

// Each rule: [regex, weight, label]. Positive weights = bullish news.
const RULES = [
  // --- Positive (tailwinds) ---
  [/cash dividend|dividend.*(declared|announced|%)|interim dividend|final dividend/i, 2, '💰 Dividend'],
  [/bonus\s*(shares|issue)/i, 2, '🎁 Bonus shares'],
  [/record (date )?.*(profit|earning)|profit.*(rose|up|increase|grew|growth|higher|surge)|higher profit|growth in (profit|earning)|record (profit|earning)|strong (result|earning)/i, 3, '📈 Profit up'],
  [/expansion|new (plant|branch|factory|unit|store|outlet|line)|capacity (expansion|increase|enhancement|addition)|commencement of (commercial )?production|balancing[, ]*modernization|BMR|set[- ]?up a? ?(new )?(plant|unit)/i, 3, '🏭 Expansion / new plant'],
  [/(won|secured|awarded|received|bagged).*(contract|order|tender|LOI|project)|contract (win|awarded|secured)|new order|order book|letter of (intent|award)/i, 3, '📝 Contract / order won'],
  [/acquisition|acquire|acquires|joint venture|strategic (investment|partnership)|stake acquisition/i, 2, '🤝 Acquisition / JV'],
  [/credit rating.*(upgrade|maintained|assigned|affirmed at)|rating upgrade|upgraded to/i, 2, '⭐ Rating upgrade'],
  [/buy-?back|share buyback|buyback of shares/i, 2, '🔁 Buyback'],

  // --- Negative (headwinds) ---
  [/net loss|incurred a loss|posted a loss|\bloss\b(?!.*adjust)/i, -3, '📉 Loss'],
  [/profit.*(decline|declined|down|fell|drop|lower|decrease|slump)|decline in (profit|earning)|lower profit|earnings (fell|dropped)/i, -3, '📉 Profit down'],
  [/right\s*shares|rights?\s*issue|further issue of capital|renounceable/i, -3, '⚠ Rights issue (dilution)'],
  [/\bdefault(er|ed)?\b/i, -4, '🚨 Default'],
  [/de-?list|delist/i, -4, '🚨 De-listing'],
  [/suspension|suspend(ed)? (from )?trading|trading.*suspend/i, -4, '🚨 Trading suspension'],
  [/winding[- ]?up|liquidation|insolven/i, -4, '🚨 Winding up'],
  [/resignation|resigned|cessation of|stepped down/i, -1, '👤 Resignation'],
  [/litigation|lawsuit|penalty|fine imposed|show cause|adverse (order|judgment)/i, -2, '⚖ Litigation / penalty'],
  [/shut ?down|closure of (plant|unit)|plant.*(closed|shut|halt)|production.*(halt|suspend|stopped)/i, -3, '🛑 Plant shutdown'],
];

const NEUTRAL_TAG = '•';

/** Classify a single filing title. */
export function classifyFiling(title) {
  const t = title || '';
  for (const [re, weight, label] of RULES) {
    if (re.test(t)) return { weight, label, tone: weight > 0 ? 'pos' : 'neg' };
  }
  return { weight: 0, label: NEUTRAL_TAG, tone: 'neutral' };
}

/**
 * @param {Array<{title?:string,date?:string}>} items  real filings (newest first)
 * @param {object} [a]  optional analyze() result (for the combined technical line)
 */
export function analyzeNews(items, a) {
  const list = (items || []).map((it) => ({ ...it, ...classifyFiling(it.title) }));
  const pos = list.filter((x) => x.tone === 'pos');
  const neg = list.filter((x) => x.tone === 'neg');
  const score = list.reduce((s, x) => s + x.weight, 0);

  let label; let tone; let summary;
  if (!list.length) { label = 'No recent filings'; tone = 'neutral'; summary = 'Nothing notable filed recently.'; }
  else if (pos.length && neg.length) { label = 'Mixed news'; tone = 'neutral'; summary = `${pos.length} positive vs ${neg.length} negative recent filing(s) — read both sides.`; }
  else if (score >= 2) { label = 'Positive news'; tone = 'pos'; summary = `Recent filings lean positive (${pos.map((p) => p.label.replace(/^[^ ]+ /, '')).slice(0, 3).join(', ')}) — a potential tailwind.`; }
  else if (score <= -2) { label = 'Negative news'; tone = 'neg'; summary = `Recent filings lean negative (${neg.map((n) => n.label.replace(/^[^ ]+ /, '')).slice(0, 3).join(', ')}) — a headwind; be cautious.`; }
  else { label = 'Neutral / routine'; tone = 'neutral'; summary = 'Mostly routine filings (board meetings, disclosures) — no strong news catalyst.'; }

  // Combine with the technical trend for a plain verdict.
  let verdict = null;
  if (a && a.ok) {
    const up = a.stage?.stage === 2 || a.bullishProbability >= 60;
    const down = a.stage?.stage === 4 || a.bullishProbability < 40;
    if (tone === 'pos' && up) verdict = '✅ Good news + technical up-trend — the stronger combination. News supports the chart.';
    else if (tone === 'pos' && down) verdict = '⚠ Good news BUT the chart is in a down-trend — news alone rarely turns a down-trend; wait for the price to confirm (reclaim its averages) before trusting it.';
    else if (tone === 'neg' && down) verdict = '⛔ Bad news + down-trend — both point the same way (down). Avoid / protect capital.';
    else if (tone === 'neg' && up) verdict = '⚠ Bad news in an up-trend — watch for the trend to crack; tighten your stop.';
    else if (up) verdict = 'Technical up-trend with no strong news either way — the chart leads here.';
    else if (down) verdict = 'Technical down-trend with no strong news to save it — stay cautious.';
    else verdict = 'No strong news and a mixed chart — no edge; wait.';
  }

  return { list, pos: pos.length, neg: neg.length, neutral: list.length - pos.length - neg.length, score, label, tone, summary, verdict };
}
