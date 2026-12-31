/**
 * Arsvibe — OpenAI-compatible API client.
 *
 * Works with any OpenAI-style endpoint, including https://bansos.gratis/v1:
 *   - GET  {base}/models              → list available models
 *   - POST {base}/chat/completions    → chat completion (streaming + non-streaming)
 *
 * The API key and base URL are supplied per-request (headers) and are never
 * persisted by the server.
 */
'use strict';

const DEFAULT_BASE_URL = 'https://bansos.gratis/v1';
const REQUEST_TIMEOUT_MS = 120000;

/** Normalize a base URL: trim whitespace and trailing slashes. */
function normalizeBaseUrl(raw) {
  let base = String(raw || '').trim();
  if (!base) return DEFAULT_BASE_URL;
  // If the user pasted a bare host or one without /v1, keep what they gave —
  // the endpoint paths are appended as-is.
  return base.replace(/\/+$/, '');
}

function apiHeaders(apiKey) {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${String(apiKey || '').trim()}`,
  };
}

/** Map upstream HTTP errors to a friendly message. */
function describeHttpError(status, bodyText) {
  let detail = bodyText;
  try {
    const parsed = JSON.parse(bodyText);
    detail = parsed.error?.message || parsed.message || parsed.error || bodyText;
  } catch {
    detail = bodyText || '';
  }
  detail = String(detail).slice(0, 400);
  const map = {
    401: `Authentication failed (401). Check that your API key is correct and valid for this endpoint. ${detail}`,
    403: `Access forbidden (403). Your API key may not have access to this model or endpoint. ${detail}`,
    404: `Endpoint not found (404). Verify the base URL${detail ? ` — ${detail}` : ''}.`,
    422: `Invalid request (422). The model or parameters may be unsupported. ${detail}`,
    429: `Rate limited (429). Wait a moment and try again. ${detail}`,
  };
  if (map[status]) return map[status];
  if (status >= 500) return `Provider server error (${status}). The upstream API is having issues. ${detail}`;
  return `Upstream error (${status}). ${detail}`;
}

/**
 * GET {base}/models — list models.
 * Returns { ok, models: [{id, name}], error }.
 */
async function listModels({ baseUrl, apiKey }) {
  const base = normalizeBaseUrl(baseUrl);
  const start = Date.now();
  try {
    const res = await fetch(`${base}/models`, {
      method: 'GET',
      headers: apiHeaders(apiKey),
      signal: AbortSignal.timeout(20000),
    });
    const latencyMs = Date.now() - start;
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, latencyMs, models: [], error: describeHttpError(res.status, text) };
    }
    const data = JSON.parse(text);
    const raw = Array.isArray(data) ? data : data.data || data.models || [];
    const models = raw
      .map((m) => ({
        id: typeof m === 'string' ? m : m.id,
        name: typeof m === 'string' ? m : m.name || m.id,
      }))
      .filter((m) => m.id)
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));
    return { ok: true, latencyMs, models, error: null };
  } catch (err) {
    const latencyMs = Date.now() - start;
    if (err.name === 'TimeoutError') {
      return { ok: false, latencyMs, models: [], error: 'Connection timed out. Check the base URL and your network.' };
    }
    return {
      ok: false,
      latencyMs,
      models: [],
      error: `Could not reach the API: ${err.message}. Check the base URL (${base}) and your network/proxy.`,
    };
  }
}

/**
 * Full connection test: verifies reachability, auth and model list.
 */
async function testConnection({ baseUrl, apiKey }) {
  const base = normalizeBaseUrl(baseUrl);
  const result = await listModels({ baseUrl, apiKey });
  return {
    ok: result.ok,
    baseUrl: base,
    latencyMs: result.latencyMs,
    modelCount: result.models.length,
    models: result.models.slice(0, 50),
    error: result.error,
  };
}

/**
 * Stream a chat completion. Returns an async generator of normalized events:
 *   { type: 'delta', content }        — text chunk
 *   { type: 'tool_calls', calls: [{ id, name, arguments }] }  — tool calls
 *   { type: 'usage', usage }          — final usage if provided
 *   { type: 'done' }
 * Throws on upstream/network error.
 *
 * Some providers ignore `stream` and return a plain JSON body; that case is
 * handled too.
 */
async function* streamChat({ baseUrl, apiKey, body, onUsage, signal }) {
  const base = normalizeBaseUrl(baseUrl);
  const payload = { ...body, stream: true };
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: apiHeaders(apiKey),
    body: JSON.stringify(payload),
    signal: signal || AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(describeHttpError(res.status, text));
  }

  const contentType = res.headers.get('content-type') || '';

  // Non-streaming JSON fallback (provider ignored the stream flag)
  if (!contentType.includes('text/event-stream')) {
    const data = await res.json();
    const choice = data.choices?.[0]?.message || {};
    if (choice.content) yield { type: 'delta', content: choice.content };
    if (choice.tool_calls && choice.tool_calls.length) {
      yield {
        type: 'tool_calls',
        calls: choice.tool_calls.map((tc) => ({
          id: tc.id || `call_${Math.random().toString(36).slice(2, 10)}`,
          name: tc.function?.name || '',
          arguments: tc.function?.arguments || '{}',
        })),
      };
    }
    if (data.usage) {
      yield { type: 'usage', usage: data.usage };
      if (onUsage) onUsage(data.usage);
    }
    yield { type: 'done' };
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const toolCalls = new Map(); // index → { id, name, arguments }
  let sawToolCalls = false;
  let usage = null;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith(':')) continue; // comment / keepalive
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') {
          if (sawToolCalls) {
            yield { type: 'tool_calls', calls: [...toolCalls.values()] };
          }
          if (usage) yield { type: 'usage', usage };
          yield { type: 'done' };
          return;
        }
        let chunk;
        try {
          chunk = JSON.parse(data);
        } catch {
          continue;
        }
        if (chunk.usage) {
          usage = chunk.usage;
          if (onUsage) onUsage(chunk.usage);
        }
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta || {};
        if (delta.content) yield { type: 'delta', content: delta.content };
        if (delta.tool_calls && delta.tool_calls.length) {
          sawToolCalls = true;
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            const existing = toolCalls.get(idx) || { id: '', name: '', arguments: '' };
            if (tc.id) existing.id = tc.id;
            if (tc.function?.name) existing.name += tc.function.name;
            if (tc.function?.arguments) existing.arguments += tc.function.arguments;
            toolCalls.set(idx, existing);
          }
        }
      }
    }
    // Stream ended without [DONE]
    if (sawToolCalls || toolCalls.size) {
      yield { type: 'tool_calls', calls: [...toolCalls.values()] };
    }
    if (usage) yield { type: 'usage', usage };
    yield { type: 'done' };
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

/**
 * Non-streaming chat completion. Returns the full assistant message.
 */
async function completeChat({ baseUrl, apiKey, body, signal }) {
  const base = normalizeBaseUrl(baseUrl);
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: apiHeaders(apiKey),
    body: JSON.stringify({ ...body, stream: false }),
    signal: signal || AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(describeHttpError(res.status, text));
  }
  const data = await res.json();
  const choice = data.choices?.[0]?.message || {};
  return {
    content: choice.content || '',
    toolCalls: choice.tool_calls || [],
    usage: data.usage || null,
    finishReason: data.choices?.[0]?.finish_reason || null,
  };
}

module.exports = {
  DEFAULT_BASE_URL,
  normalizeBaseUrl,
  listModels,
  testConnection,
  streamChat,
  completeChat,
};
