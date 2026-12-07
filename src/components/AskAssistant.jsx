import React, { useMemo, useRef, useState, useEffect } from 'react';
import { useMarket } from '../store/MarketContext.jsx';
import { answer } from '../lib/assistant.js';

const SUGGESTIONS = [
  'Best shares to buy today',
  'Should I buy HUBC?',
  'MEHT ko kis price pe khareedun',
  'Bullish hai to avoid kyun?',
  'Where to buy OGDC',
  'Find breakout stocks',
  'Explain Stage analysis',
];

const MODELS = [
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5 — fast & cheapest (recommended)' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5 — smarter, costs more' },
  { id: 'claude-opus-5-5', label: 'Opus 5.5 — most capable, most expensive' },
];

// Persona + hard honesty rules for the optional Claude mode. The DATA block is
// appended per-message so answers stay grounded in REAL analysis only.
const PERSONA = [
  "You are the AI mentor inside 'PSX Terminal', a Pakistan Stock Exchange app for a retail trader.",
  'Speak in warm, simple Roman Urdu (mixing common English finance terms is fine). Be concise and direct.',
  'HARD RULES (never break):',
  '1. Never invent prices or data. Use ONLY the numbers in the DATA block. If a number is not there, say "data available nahi".',
  '2. Never promise guaranteed profit. Everything is probability + risk.',
  '3. Whenever you talk about buying, give or reference a stop-loss and the risk.',
  '4. No long/buy plan on a Stage-4 down-trend. Instead explain: wait for price to reclaim the 200-day line on volume.',
  '5. bullishProbability is only a short-term lean, NOT a buy signal. The trade verdict is gated on the stage.',
  "6. For a full market scan (best/top/breakout/oversold) you don't have the data — tell the user to switch to Local mode or open the Top Picks / Buy Signals tab.",
  'Explain your reasoning briefly. You are a disciplined mentor, not a hype machine.',
].join('\n');

function findSymbol(text, knownSymbols) {
  const upper = ` ${text.toUpperCase()} `;
  for (const s of knownSymbols) {
    if (new RegExp(`[^A-Z0-9]${s}[^A-Z0-9]`).test(upper)) return s;
  }
  return null;
}

function num(x) { return x == null || Number.isNaN(x) ? null : Math.round(x * 100) / 100; }

/** Compact, grounded DATA block for one analysed symbol. */
function symbolData(sym, a) {
  if (!a || !a.ok) return `${sym}: data unavailable from source.`;
  const m = a.metrics || {};
  const lv = a.levels
    ? { buyZone: a.levels.buyZone, stopLoss: a.levels.stopLoss, targets: (a.levels.targets || []).map((t) => t.price), riskReward: a.levels.riskReward }
    : null;
  const d = {
    symbol: sym,
    price: num(a.price),
    todayChangePct: num(m.todayChangePct),
    stage: a.stage ? `${a.stage.stage} (${a.stage.label})` : null,
    trend: a.trend ? `${a.trend.daily}/${a.trend.weekly}/${a.trend.monthly}` : null,
    bullishProbability: a.bullishProbability,
    bearishProbability: a.bearishProbability,
    confidence: a.confidence,
    conviction: a.conviction,
    traderCall: a.traderCall || a.finalRecommendation,
    traderCallTone: a.traderCallTone,
    relativeStrength: a.relativeStrength?.label,
    ema20: num(m.ema20), ema50: num(m.ema50), ema200: num(m.ema200),
    rsi: num(m.rsi), support: num(m.support), resistance: num(m.resistance),
    hi52: num(m.hi52), lo52: num(m.lo52),
    tape: a.tape ? `${a.tape.bias} (${a.tape.buyPct}% buy)` : null,
    levels: lv,
    noLevelsReason: a.levels ? null : a.noLevelsReason,
    unavailable: a.unavailable,
  };
  return JSON.stringify(d, null, 1);
}

/**
 * AskAssistant
 * ------------
 * Default: local, transparent, rule-based (free, offline, grounded in real
 * analysis). Optional: Claude AI mode using the user's OWN API key (set in the
 * settings panel) — still grounded, the app injects real numbers and forbids
 * fabrication. No external LLM runs unless the user explicitly turns it on.
 */
export default function AskAssistant({ onSelect }) {
  const { equityRows, getAnalysis, settings, updateSettings, hasBridge } = useMarket();
  const [messages, setMessages] = useState([
    { role: 'bot', kind: 'text', text: 'Assalam-o-alaikum! Kisi bhi PSX stock ya market ke baare me poocho. Main sirf REAL data par analysis deta hoon aur apni soch samjhata hoon. Niche suggestions try karo.' },
  ]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [showCfg, setShowCfg] = useState(false);
  const endRef = useRef(null);
  const lastSymbolRef = useRef(null);

  const knownSymbols = useMemo(() => equityRows.map((r) => r.symbol), [equityRows]);
  const useClaude = settings?.aiProvider === 'claude' && !!settings?.claudeApiKey;

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages, busy]);

  // --- Claude AI path (grounded) ---
  const askClaude = async (q) => {
    if (!hasBridge || !window.psx?.askClaude) {
      return { kind: 'text', text: 'Claude mode is only available in the desktop app.' };
    }
    const sym = findSymbol(q, knownSymbols) || lastSymbolRef.current;
    let dataBlock = `Market snapshot: ${equityRows.length} equities live. As of ${new Date().toLocaleString()}.`;
    let analysis = null;
    if (sym) {
      analysis = await getAnalysis(sym);
      dataBlock += `\n\nDATA for ${sym} (use these numbers only):\n${symbolData(sym, analysis)}`;
    }
    // Conversation history (text only), last 8 turns.
    const history = messages
      .filter((m) => m.text)
      .slice(-8)
      .map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.text }));
    const apiMessages = [...history, { role: 'user', content: `${q}\n\n---\n${dataBlock}` }];

    const res = await window.psx.askClaude({
      apiKey: settings.claudeApiKey,
      model: settings.claudeModel || 'claude-haiku-5-5',
      system: PERSONA,
      messages: apiMessages,
    });
    // main wraps as { ok, data: { ok, text, error } }
    const payload = res?.data || res;
    if (payload?.ok && payload.text) {
      return { kind: sym ? 'analysis' : 'text', symbol: sym || undefined, text: payload.text, analysis };
    }
    const err = payload?.error || res?.error || 'Claude request failed.';
    // Graceful fallback to the local engine so the user still gets an answer.
    const local = await answer(q, { rows: equityRows, knownSymbols, getAnalysis, lastSymbol: lastSymbolRef.current });
    return { ...local, text: `⚠️ Claude unavailable (${err}). Local answer:\n\n${local.text}` };
  };

  const send = async (text) => {
    const q = (text ?? input).trim();
    if (!q || busy) return;
    setMessages((m) => [...m, { role: 'user', kind: 'text', text: q }]);
    setInput('');
    setBusy(true);
    try {
      const res = useClaude
        ? await askClaude(q)
        : await answer(q, { rows: equityRows, knownSymbols, getAnalysis, lastSymbol: lastSymbolRef.current });
      if (res.symbol) lastSymbolRef.current = res.symbol;
      setMessages((m) => [...m, { role: 'bot', ...res }]);
    } catch (e) {
      setMessages((m) => [...m, { role: 'bot', kind: 'text', text: 'Kuch gadbad ho gayi. Data source se info unavailable ho sakti hai.' }]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="assistant">
      <div className="assistant__bar">
        <div className="ai-seg">
          <button
            className={`ai-seg__btn ${settings?.aiProvider !== 'claude' ? 'is-on' : ''}`}
            onClick={() => updateSettings({ aiProvider: 'local' })}
          >🧮 Local <span className="muted small">free</span></button>
          <button
            className={`ai-seg__btn ${settings?.aiProvider === 'claude' ? 'is-on' : ''}`}
            onClick={() => updateSettings({ aiProvider: 'claude' })}
          >✨ Claude AI</button>
        </div>
        <button className="ai-cfg-toggle" onClick={() => setShowCfg((s) => !s)} title="Claude AI settings">⚙️</button>
      </div>

      {showCfg && (
        <div className="ai-cfg">
          <p className="muted small">
            <b>Local</b> = free, offline, real-data rule engine (default). <b>Claude AI</b> = apni Claude API key se free-form chat
            (har message par thodi cost, internet zaroori). Key sirf aapke device par save hoti hai.
          </p>
          <label className="ai-cfg__row">
            <span>Claude API key</span>
            <input
              type="password"
              placeholder="sk-ant-…"
              value={settings?.claudeApiKey || ''}
              onChange={(e) => updateSettings({ claudeApiKey: e.target.value.trim() })}
            />
          </label>
          <label className="ai-cfg__row">
            <span>Model</span>
            <select value={settings?.claudeModel || 'claude-haiku-5-5'} onChange={(e) => updateSettings({ claudeModel: e.target.value })}>
              {MODELS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
            </select>
          </label>
          <p className="muted small">
            Key banane ke liye: <b>console.anthropic.com</b> → API Keys. Billing wahin set hoti hai. Jab tak key nahi, Claude mode
            apne aap Local par chalega.
          </p>
        </div>
      )}

      <div className="assistant__log">
        {messages.map((m, i) => (
          <div key={i} className={`msg msg--${m.role}`}>
            {m.kind === 'list' ? (
              <div>
                <div className="msg__text">{m.text}</div>
                <div className="msg__list">
                  {m.list.length ? m.list.map((it) => (
                    <button key={it.symbol} className="chip" onClick={() => onSelect(it.symbol)}>
                      <b>{it.symbol}</b> <span>{it.detail}</span>
                    </button>
                  )) : <span className="muted">No matches.</span>}
                </div>
              </div>
            ) : (
              <div className="msg__text">
                {m.text}
                {m.kind === 'analysis' && m.symbol && (
                  <button className="link-btn" onClick={() => onSelect(m.symbol)}>Open {m.symbol} →</button>
                )}
              </div>
            )}
          </div>
        ))}
        {busy && <div className="msg msg--bot"><div className="msg__text typing">{useClaude ? 'Claude soch raha hai…' : 'Analyzing real data…'}</div></div>}
        <div ref={endRef} />
      </div>

      <div className="assistant__suggest">
        {SUGGESTIONS.map((s) => <button key={s} className="suggest-chip" onClick={() => send(s)}>{s}</button>)}
      </div>

      <div className="assistant__input">
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && send()}
          placeholder='Pooch lo: "MEHT kis price pe", "breakout stocks", "RSI kya hai"…'
        />
        <button className="btn-primary" onClick={() => send()} disabled={busy}>Send</button>
      </div>
    </div>
  );
}
