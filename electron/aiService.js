'use strict';

/**
 * aiService.js
 * ------------
 * Optional "Claude AI" mode for the Ask Assistant. Runs ONLY when the user has
 * pasted their own Claude API key in Settings. Dependency-free: a minimal raw
 * HTTPS call to the Anthropic Messages API from the main process (no CORS,
 * key never leaves the device except in the API request itself).
 *
 * The local rule-based assistant (src/lib/assistant.js) remains the default and
 * needs none of this. This path is grounded: the renderer injects REAL analysis
 * numbers into `system`, and the prompt forbids inventing data — same honesty
 * rule as the rest of the app.
 */

const ENDPOINT = 'https://api.anthropic.com/v1/messages';
const ALLOWED_MODELS = new Set(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']);

async function askClaude(payload) {
  const { apiKey, model, system, messages } = payload || {};
  if (!apiKey || typeof apiKey !== 'string' || apiKey.length < 10) {
    return { ok: false, error: 'No Claude API key set. Add it in the assistant settings (top-right).' };
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    return { ok: false, error: 'Nothing to ask.' };
  }
  const useModel = ALLOWED_MODELS.has(model) ? model : 'claude-haiku-5-5';

  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: useModel,
        max_tokens: 1024,
        system: system || '',
        messages,
      }),
    });

    if (!res.ok) {
      let detail = '';
      try { const j = await res.json(); detail = (j && j.error && j.error.message) || ''; } catch (_) { /* ignore */ }
      if (res.status === 401) detail = detail || 'Invalid API key.';
      if (res.status === 429) detail = detail || 'Rate limited — try again in a moment.';
      return { ok: false, error: `Claude API ${res.status}${detail ? ' — ' + detail : ''}` };
    }

    const data = await res.json();
    const text = (data.content || [])
      .filter((b) => b && b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();
    if (!text) return { ok: false, error: 'Claude returned an empty response.' };
    return { ok: true, text };
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'Network error reaching Claude API.' };
  }
}

module.exports = { askClaude };
