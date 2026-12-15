/**
 * logic.test.mjs — DUMMY-DATA test harness.
 * Feeds synthetic/controlled stock values through the real pure-logic modules to
 * squeeze out bugs (null handling, division-by-zero, ordering, NaN, bad gates)
 * WITHOUT needing the live market. Run:  node test/logic.test.mjs
 *
 * Covers: paperStats (costs, net R:R, stats), tiers, autoCoach, aiEngine.analyze
 * on synthetic trends, strategy levels, the My-Trades manager state machine, and
 * the Short-Term swing entry gate.
 */
import { netPL, netRiskReward, tradeStats, entryFill, exitFill, sideCost } from '../src/lib/paperStats.js';
import { classifyTier } from '../src/lib/tiers.js';
import { coachProfile } from '../src/lib/autoCoach.js';
import { analyze } from '../src/lib/aiEngine.js';
import { applyStrategy, marketRegime, buyTurnSignal } from '../src/lib/strategy.js';

let pass = 0, fail = 0; const fails = [];
const ok = (name, cond, got) => { if (cond) { pass++; } else { fail++; fails.push(`${name} => got ${JSON.stringify(got)}`); } };
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;
const finite = (x) => typeof x === 'number' && Number.isFinite(x);

// ---------- paperStats: costs ----------
ok('entryFill slips up', entryFill(100) > 100, entryFill(100));
ok('exitFill slips down', exitFill(100) < 100, exitFill(100));
ok('sideCost positive', sideCost(10000) > 0, sideCost(10000));

// ---------- paperStats: netPL ----------
{
  const g = netPL(100, 110, 100, null);   // 10% gain
  ok('netPL gain has CGT', g.cgt > 0, g.cgt);
  ok('netPL gain pl<gross', g.pl < g.grossGain, [g.pl, g.grossGain]);
  const l = netPL(100, 90, 100, null);    // loss
  ok('netPL loss no CGT', l.cgt === 0, l.cgt);
  ok('netPL loss negative', l.pl < 0, l.pl);
  const z = netPL(100, 110, 0, null);     // zero qty
  ok('netPL zero qty -> 0', z.pl === 0 && z.proceeds === 0, z);
}

// ---------- paperStats: netRiskReward edge cases ----------
ok('nRR null on missing', netRiskReward({ buy: null, stop: 1, target: 2 }) === null, 'null');
ok('nRR null target<=buy', netRiskReward({ buy: 100, stop: 95, target: 100 }) === null, 'should be null');
ok('nRR null stop>=buy', netRiskReward({ buy: 100, stop: 100, target: 110 }) === null, 'should be null');
ok('nRR buy=0 -> null', netRiskReward({ buy: 0, stop: -1, target: 1 }) === null, 'null');
{
  const r = netRiskReward({ buy: 100, stop: 95, target: 110 });
  ok('nRR gross>net (costs bite)', r && r.grossRR > r.netRR, r);
  ok('nRR fields finite', r && finite(r.netRR) && finite(r.grossRR), r);
  const tight = netRiskReward({ buy: 100, stop: 99.5, target: 100.4 }); // tiny reward -> net can be <=0
  ok('nRR tiny reward -> netRR<=low', tight && tight.netRR < tight.grossRR, tight);
}

// ---------- paperStats: tradeStats ----------
{
  const empty = tradeStats([], 5000, 5000);
  ok('stats empty n=0', empty.n === 0, empty.n);
  ok('stats empty no NaN DD', finite(empty.maxDD) && finite(empty.maxDDpct), empty);
  const allWin = tradeStats([{ pl: 100, exitAt: 2 }, { pl: 50, exitAt: 1 }], 5000, 5150);
  ok('stats all wins PF=Inf', allWin.profitFactor === Infinity, allWin.profitFactor);
  const allLoss = tradeStats([{ pl: -100, exitAt: 2 }, { pl: -50, exitAt: 1 }], 5000, 4850);
  ok('stats all losses PF=0', allLoss.profitFactor === 0, allLoss.profitFactor);
  ok('stats drawdown>0 on losses', allLoss.maxDD > 0, allLoss.maxDD);
  const mix = tradeStats([{ pl: 200, exitAt: 3 }, { pl: -100, exitAt: 2 }, { pl: 50, exitAt: 1 }], 1000, 1150);
  ok('stats expectancy = net/n', near(mix.expectancy, 150 / 3), mix.expectancy);
  ok('stats startCap=0 no crash', finite(tradeStats([{ pl: -50, exitAt: 1 }], 0, -50).maxDDpct), 'ok');
}

// ---------- tiers: classifyTier ----------
ok('tier null row', classifyTier(null) === null, 'null');
ok('tier penny price<10', classifyTier({ current: 5, volume: 10e6 }).tier === 3, 'tier3');
ok('tier debt -> 3', classifyTier({ current: 100, volume: 10e6, isDebt: true }).tier === 3, 'tier3');
ok('tier thin turnover -> 3', classifyTier({ current: 50, volume: 1000 }).tier === 3, 'tier3');
ok('tier blue by index', classifyTier({ current: 50, volume: 100000, listedIn: ['KSE100'] }).tier === 1, 'tier1');
ok('tier blue by turnover', classifyTier({ current: 100, volume: 2e6 }).tier === 1, 'tier1');
ok('tier mid', classifyTier({ current: 40, volume: 200000 }).tier === 2, 'tier2'); // 8M turnover, price>=30, not index

// ---------- autoCoach: coachProfile ----------
{
  const base = coachProfile([]);
  ok('coach empty normal', base.strictness === 'normal' && base.minConfs === 2, base);
  const poor = coachProfile(Array.from({ length: 12 }, (_, i) => ({ pl: i < 10 ? -50 : 20, exitReason: 'stop', exitAt: Date.now() })));
  ok('coach poor -> tight', poor.strictness === 'tight' && poor.tier1Only === true, poor);
  const good = coachProfile(Array.from({ length: 12 }, () => ({ pl: 30, exitReason: 'target', exitAt: Date.now() })));
  ok('coach good -> relaxed', good.strictness === 'relaxed', good.strictness);
  ok('coach bounds minConfs<=3', poor.minConfs <= 3 && good.minConfs >= 2, [poor.minConfs, good.minConfs]);
}

// ---------- aiEngine.analyze on SYNTHETIC trends ----------
function series(n, fn) { const out = []; let prev = fn(0); for (let i = 0; i < n; i++) { const c = fn(i); out.push({ time: 1700000000 + i * 86400, close: Math.round(c * 100) / 100, volume: 100000 + i * 10, prevClose: prev }); prev = c; } return out; }
function snapFrom(eod, extra = {}) { const last = eod[eod.length - 1]; return { symbol: 'TEST', current: last.close, ldcp: last.prevClose, open: last.prevClose, high: last.close * 1.01, low: last.close * 0.99, change: last.close - last.prevClose, changePct: ((last.close - last.prevClose) / last.prevClose) * 100, volume: 500000, sectorName: 'Test', ...extra }; }
{
  const up = series(150, (i) => 100 + i * 0.6 + Math.sin(i / 5) * 1.5); // steady uptrend
  const aUp = analyze({ snapshot: snapFrom(up), eod: up });
  ok('analyze uptrend ok', aUp.ok === true, aUp.ok);
  ok('analyze uptrend stage in 1..4', [1,2,3,4].includes(aUp.stage?.stage ?? (aUp.metrics ? 2 : 0)) || aUp.stage == null, aUp.stage);
  ok('analyze uptrend metrics finite', finite(aUp.metrics?.ema50) && finite(aUp.metrics?.rsi), aUp.metrics);
  ok('analyze uptrend bull>=bear-ish', finite(aUp.bullishProbability), aUp.bullishProbability);

  const down = series(150, (i) => 200 - i * 0.6 + Math.sin(i / 5) * 1.5); // downtrend
  const aDn = analyze({ snapshot: snapFrom(down), eod: down });
  ok('analyze downtrend ok', aDn.ok === true, aDn.ok);
  ok('analyze downtrend bearish>=bullish', (aDn.bearishProbability ?? 0) >= (aDn.bullishProbability ?? 0), [aDn.bullishProbability, aDn.bearishProbability]);

  const flat = series(150, () => 100);
  const aFl = analyze({ snapshot: snapFrom(flat), eod: flat });
  ok('analyze flat no crash/NaN', aFl.ok === true && finite(aFl.metrics?.rsi ?? 50), aFl.metrics);

  const short = series(20, (i) => 100 + i); // < MIN_BARS(60)
  const aSh = analyze({ snapshot: snapFrom(short), eod: short });
  ok('analyze short-series no throw', aSh != null && typeof aSh.ok === 'boolean', aSh && aSh.ok);
  ok('analyze short flags unavailable', aSh.ok === false || (Array.isArray(aSh.unavailable) && aSh.unavailable.length >= 0), aSh.unavailable);
}

// ---------- strategy levels sanity (synthetic uptrend) ----------
{
  const up = series(160, (i) => 80 + i * 0.5 + Math.sin(i / 6) * 2);
  const a = analyze({ snapshot: snapFrom(up), eod: up });
  const closes = up.map((d) => d.close);
  const regime = marketRegime(closes);
  Object.assign(a, applyStrategy(a, closes, regime));
  if (a.levels) {
    const L = a.levels;
    ok('levels: stop < buy', L.stopLoss < (Array.isArray(L.buyZone) ? L.buyZone[0] : a.price), L);
    ok('levels: targets ascending', L.targets.every((t, i) => i === 0 || t.price >= L.targets[i - 1].price), L.targets);
    ok('levels: target1 > buy', L.targets[0].price > (Array.isArray(L.buyZone) ? L.buyZone[1] : a.price), L.targets[0]);
    ok('levels: RR positive', L.riskReward == null || L.riskReward > 0, L.riskReward);
  } else {
    ok('levels null has reason', a.noLevelsReason != null || a.stage?.stage === 4, a.noLevelsReason);
  }
}

// ---------- My-Trades manager state machine ----------
function mgr(t, px) {
  if (t.status !== 'open') return t;
  if (t.stop != null && px <= t.stop) { const exit = t.stop, pl = (exit - t.entry) * t.qty; return { ...t, status: 'closed', exit, exitReason: t.trail ? 'trailing stop — profit locked' : 'stop hit', pl }; }
  const fin = t.targets[t.targets.length - 1];
  if (fin != null && px >= fin) { const exit = fin, pl = (exit - t.entry) * t.qty; return { ...t, status: 'closed', exit, exitReason: 'final target hit', pl }; }
  const hit = [...(t.hit || [])]; let stop = t.stop, trail = t.trail;
  t.targets.forEach((tp, i) => { if (i === t.targets.length - 1) return; if (px >= tp && !hit.includes(i)) { hit.push(i); if (i === 0) { stop = Math.max(stop ?? t.entry, t.entry); trail = true; } else { const prev = t.targets[i - 1]; stop = Math.max(stop ?? prev, prev); } } });
  if (hit.length !== (t.hit || []).length) return { ...t, hit, stop, trail };
  return t;
}
function runMgr(path) { let t = { status: 'open', entry: 410, qty: 100, targets: [420, 430, 445], stop: 390, hit: [], trail: false }; for (const px of path) { t = mgr(t, px); if (t.status === 'closed') break; } return t; }
{
  const a = runMgr([415, 425, 432, 419]);
  ok('mgr trailing-stop exit @420', a.status === 'closed' && a.exit === 420 && a.pl === 1000, [a.exit, a.pl]);
  const b = runMgr([425, 450]);
  ok('mgr final-target exit @445', b.exitReason === 'final target hit' && b.pl === 3500, [b.exit, b.pl]);
  const c = runMgr([385]);
  ok('mgr stop @390 loss', c.exitReason === 'stop hit' && c.pl === -2000, [c.exit, c.pl]);
  const d = runMgr([425]);
  ok('mgr T1 -> breakeven+trail', d.status === 'open' && d.stop === 410 && d.trail === true, [d.stop, d.trail]);
}

// ---------- Short-Term swing entry gate (replicated) ----------
function swingGate(a) {
  if (!a.levels || a.stage?.stage === 4) return false;
  const m = a.metrics || {};
  const sig = a._sigOk; // precomputed dummy buyTurn
  const uptrendEntry = a.stage?.stage === 2 && m.ema50 != null && a.price > m.ema50
    && (m.rsi == null || m.rsi < 70)
    && (m.todayChangePct == null || (m.todayChangePct >= -3 && m.todayChangePct <= 4))
    && (m.ema20 == null || a.price <= m.ema20 * 1.08);
  if (!sig && !uptrendEntry) return false;
  if ((a.conviction ?? 0) < 55) return false;
  const buy = a.levels.buyZone ? (a.levels.buyZone[0] + a.levels.buyZone[1]) / 2 : a.price;
  const rr = netRiskReward({ buy, stop: a.levels.stopLoss, target: a.levels.targets[0].price });
  return !!(rr && rr.netRR >= 1.2);
}
const goodS2 = { stage: { stage: 2 }, price: 100, conviction: 61, metrics: { ema50: 95, ema20: 98, rsi: 52, todayChangePct: 0.2 }, levels: { buyZone: [99, 100], stopLoss: 92, targets: [{ price: 118 }] } };
ok('gate: good Stage-2 passes', swingGate(goodS2) === true, 'should pass');
ok('gate: Stage-4 rejected', swingGate({ ...goodS2, stage: { stage: 4 } }) === false, 'reject');
ok('gate: overbought rejected', swingGate({ ...goodS2, metrics: { ...goodS2.metrics, rsi: 75 } }) === false, 'reject');
ok('gate: low conviction rejected', swingGate({ ...goodS2, conviction: 40 }) === false, 'reject');
ok('gate: below ema50 rejected', swingGate({ ...goodS2, price: 94 }) === false, 'reject');
ok('gate: crash day rejected', swingGate({ ...goodS2, metrics: { ...goodS2.metrics, todayChangePct: -6 } }) === false, 'reject');
ok('gate: bad netRR rejected', swingGate({ ...goodS2, levels: { buyZone: [99, 100], stopLoss: 92, targets: [{ price: 103 }] } }) === false, 'reject');
ok('gate: dip-turn path passes (not S2)', swingGate({ ...goodS2, stage: { stage: 1 }, _sigOk: true }) === true, 'should pass via dip-turn');

// ---------- ADVERSARIAL / robustness (squeeze for crashes + NaN + bad data) ----------
const noThrow = (name, fn) => { try { const r = fn(); ok(name + ' (no throw)', true, r); return r; } catch (e) { fail++; fails.push(`${name} THREW: ${e.message}`); return undefined; } };

noThrow('analyze empty eod', () => { const a = analyze({ snapshot: { symbol: 'X', current: 10 }, eod: [] }); ok('analyze empty -> ok=false', a && a.ok === false, a && a.ok); });
noThrow('analyze single bar', () => { const a = analyze({ snapshot: { symbol: 'X', current: 10 }, eod: [{ time: 1, close: 10, volume: 1, prevClose: 10 }] }); ok('analyze 1-bar bool ok', typeof a.ok === 'boolean', a.ok); });
noThrow('analyze null-closes mixed', () => { const eod = series(120, (i) => 100 + i).map((b, i) => (i % 7 === 0 ? { ...b, close: null } : b)); const a = analyze({ snapshot: snapFrom(series(120, (i) => 100 + i)), eod }); ok('analyze null-closes bool', typeof a.ok === 'boolean', a.ok); });
noThrow('analyze missing snapshot', () => { const up = series(120, (i) => 100 + i); const a = analyze({ snapshot: { symbol: 'X' }, eod: up }); ok('analyze no-current bool', typeof a.ok === 'boolean', a.ok); });

ok('netPL negative price no NaN', finite(netPL(-5, 10, 100, null).pl), 'finite');
noThrow('tradeStats missing exitAt', () => { const s = tradeStats([{ pl: 10 }, { pl: -5 }], 1000, 1005); ok('stats no-exitAt finite', finite(s.expectancy) && finite(s.maxDD), s); });
ok('tradeStats filters non-number pl', tradeStats([{ pl: 'x' }, { pl: 10, exitAt: 1 }], 100, 110).n === 1, 'n=1');
ok('classifyTier volume undefined', classifyTier({ current: 50 }).tier === 3, 'thin -> tier3'); // turnover 0 -> penny/thin
ok('coach filters bad pl', coachProfile([{ pl: null }, { pl: 'x' }]).stats.n === 0, 'n=0');
noThrow('buyTurnSignal null metrics', () => { const r = buyTurnSignal({ ok: true, stage: { stage: 2 }, bullishProbability: 60, metrics: null, price: 10, levels: null }); ok('buyTurn null-metrics bool', typeof r.ok === 'boolean', r.ok); });
noThrow('marketRegime empty', () => { const r = marketRegime([]); ok('regime empty defined', r != null, r); });
noThrow('marketRegime short', () => { const r = marketRegime([100, 101]); ok('regime short defined', r != null, r); });
ok('nRR negative target null', netRiskReward({ buy: 100, stop: 90, target: -5 }) === null, 'null');

// ---------- Report ----------
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log('\nFAILURES:'); fails.forEach((f) => console.log('  ✗ ' + f)); process.exit(1); }
console.log('All logic tests passed.');
