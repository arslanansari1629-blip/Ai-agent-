/**
 * Arsvibe — OpenAI-compatible API client.
 *
 * Hardened for free / non-standard providers (e.g. https://bansos.gratis/v1):
 *  - Sends both `Authorization: Bearer` and `x-api-key` (some proxies expect either)
 *  - Always sends `max_tokens` (some providers 400 without it)
 *  - Streaming attempt with first-byte + overall timeouts; automatically
 *    falls back to a non-streaming completion if streaming fails or hangs
 *  - Tolerates providers that ignore `stream: true` and answer with plain JSON
 *  - Full error bodies surfaced for easy debugging
 */
'use strict';

const DEFAULT_BASE_URL = 'https://bansos.gratis/v1';
const DEFAULT_MAX_TOKENS = 2048;

// Timeouts (ms)
const STREAM_TIMEOUT_MS = 60000;       // overall streaming attempt
const FIRST_BYTE_TIMEOUT_MS = 20000;   // no data received within this → abort stream
const REQUEST_TIMEOUT_MS = 120000;     // non-streaming completion
const PROBE_TIMEOUT_MS = 20000;        // minimal chat probe used by /api/test

const USER_AGENT = 'Arsvibe/1.0.0';

function normalizeBaseUrl(raw) {
  let base = String(raw || '').trim();
  if (!base) return DEFAULT_BASE_URL;
  return base.replace(/\/+$/, '');
}

function apiHeaders(apiKey) {
  const key = String(apiKey || '').trim();
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${key}`,
    'x-api-key': key,
    'User-Agent': USER_AGENT,
  };
}

function describeHttpError(status, bodyText) {
  let detail = bodyText;
  try {
    const parsed = JSON.parse(bodyText);
    detail = parsed.error?.message || parsed.message || parsed.error || bodyText;
  } catch {
    detail = bodyText || '';
  }
  detail = String(detail).slice(0, 500);
  const map = {
    400: `Invalid request (400). Check the model name and parameters. ${detail}`,
    401: `Authentication failed (401). Check that your API key is correct and valid for this endpoint. ${detail}`,
    403: `Access forbidden (403). Your API key may not have access to this model or endpoint. ${detail}`,
    404: `Endpoint or model not found (404). Verify the base URL and model name. ${detail}`,
    413: `Request too large (413). Reduce the message length or max tokens. ${detail}`,
    422: `Invalid request (422). The model or parameters may be unsupported. ${detail}`,
    429: `Rate limited (429). Wait a moment and try again. ${detail}`,
  };
  if (map[status]) return map[status];
  if (status >= 500) return `Provider server error (${status}). The upstream API is having issues. ${detail}`;
  return `Upstream error (${status}). ${detail}`;
}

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
 * Minimal chat completion probe — used by /api/test to verify that the
 * provider actually answers chat requests (models loading does not guarantee
 * chat works on free providers).
 */
async function probeChat({ baseUrl, apiKey, model }) {
  try {
    const result = await completeChat({
      baseUrl,
      apiKey,
      body: { model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return { ok: true, content: String(result.content || '').slice(0, 120) };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

function extractToolCalls(toolCalls) {
  return toolCalls.map((tc) => ({
    id: tc.id || `call_${Math.random().toString(36).slice(2, 10)}`,
    name: tc.function?.name || '',
    arguments: tc.function?.arguments || '{}',
  }));
}

/**
 * Streaming chat completion. Throws on hard errors; on timeout / provider
 * rejection of streaming, callers should fall back via chatCompletion().
 */
async function* streamChat({ baseUrl, apiKey, body, onUsage, signal }) {
  const base = normalizeBaseUrl(baseUrl);
  const payload = { ...body, stream: true };
  if (!payload.max_tokens) payload.max_tokens = DEFAULT_MAX_TOKENS;

  const ac = new AbortController();
  const onSignalAbort = () => ac.abort(signal.reason);
  if (signal) {
    if (signal.aborted) ac.abort(signal.reason);
    else signal.addEventListener('abort', onSignalAbort, { once: true });
  }
  const overall = AbortSignal.timeout(STREAM_TIMEOUT_MS);
  const onOverall = () => ac.abort(overall.reason);
  overall.addEventListener('abort', onOverall, { once: true });
  const firstByteTimer = setTimeout(
    () => ac.abort(new Error(`No response received within ${FIRST_BYTE_TIMEOUT_MS / 1000}s`)),
    FIRST_BYTE_TIMEOUT_MS,
  );
  let firstByteSeen = false;

  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: apiHeaders(apiKey),
      body: JSON.stringify(payload),
      signal: ac.signal,
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(describeHttpError(res.status, text));
    }

    const contentType = res.headers.get('content-type') || '';

    // Provider ignored stream:true and answered with plain JSON.
    if (!contentType.includes('text/event-stream')) {
      const data = await res.json();
      if (data.error) throw new Error(describeHttpError(200, JSON.stringify(data.error)));
      const choice = data.choices?.[0]?.message || {};
      if (choice.reasoning_content) yield { type: 'reasoning', content: choice.reasoning_content };
      if (choice.content) yield { type: 'delta', content: choice.content };
      if (choice.tool_calls && choice.tool_calls.length) {
        yield { type: 'tool_calls', calls: extractToolCalls(choice.tool_calls) };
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

    const toolCalls = new Map();
    let sawToolCalls = false;
    let usage = null;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!firstByteSeen) {
          firstByteSeen = true;
          clearTimeout(firstByteTimer);
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || line.startsWith(':')) continue;
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') {
            if (sawToolCalls) yield { type: 'tool_calls', calls: [...toolCalls.values()] };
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
          if (delta.reasoning_content) yield { type: 'reasoning', content: delta.reasoning_content };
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
      if (sawToolCalls || toolCalls.size) {
        yield { type: 'tool_calls', calls: [...toolCalls.values()] };
      }
      if (usage) yield { type: 'usage', usage };
      yield { type: 'done' };
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      // Client aborted (Stop button) → propagate as-is.
      if (signal && signal.aborted) throw err;
      // Otherwise it was our timeout → descriptive error so the caller can fall back.
      throw new Error(`The provider did not respond to the streaming request within ${STREAM_TIMEOUT_MS / 1000}s.`);
    }
    throw err;
  } finally {
    clearTimeout(firstByteTimer);
    overall.removeEventListener('abort', onOverall);
    if (signal) signal.removeEventListener('abort', onSignalAbort);
  }
}

/**
 * Non-streaming chat completion.
 */
async function completeChat({ baseUrl, apiKey, body, signal }) {
  const base = normalizeBaseUrl(baseUrl);
  const payload = { ...body, stream: false };
  if (!payload.max_tokens) payload.max_tokens = DEFAULT_MAX_TOKENS;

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
  const data = await res.json();
  if (data.error) throw new Error(describeHttpError(200, JSON.stringify(data.error)));
  const choice = data.choices?.[0]?.message || {};
  return {
    content: choice.content || '',
    reasoning: choice.reasoning_content || '',
    toolCalls: choice.tool_calls || [],
    usage: data.usage || null,
    finishReason: data.choices?.[0]?.finish_reason || null,
  };
}

/**
 * Streaming chat with automatic fallback: if the streaming attempt fails
 * (provider rejects stream:true, times out, hangs), retry once as a
 * non-streaming completion and yield the full answer as a single delta.
 * Yields the same event shapes as streamChat.
 */
async function* chatCompletion({ baseUrl, apiKey, body, onUsage, signal }) {
  let sawDelta = false;
  try {
    for await (const event of streamChat({ baseUrl, apiKey, body, onUsage, signal })) {
      if (event.type === 'delta') sawDelta = true;
      yield event;
    }
  } catch (err) {
    // Client aborted or we already streamed partial content → no fallback.
    if ((signal && signal.aborted) || sawDelta) throw err;

    const result = await completeChat({ baseUrl, apiKey, body, signal });
    if (result.reasoning) yield { type: 'reasoning', content: result.reasoning };
    if (result.content) yield { type: 'delta', content: result.content };
    if (result.toolCalls && result.toolCalls.length) {
      yield { type: 'tool_calls', calls: extractToolCalls(result.toolCalls) };
    }
    if (result.usage) {
      yield { type: 'usage', usage: result.usage };
      if (onUsage) onUsage(result.usage);
    }
    yield { type: 'done' };
  }
}

module.exports = {
  DEFAULT_BASE_URL,
  DEFAULT_MAX_TOKENS,
  normalizeBaseUrl,
  listModels,
  testConnection,
  probeChat,
  streamChat,
  completeChat,
  chatCompletion,
};
