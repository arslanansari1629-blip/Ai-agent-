/**
 * Arsvibe — backend API client (fetch + SSE streaming).
 */
(function (global) {
  'use strict';

  function headers(baseUrl, apiKey) {
    return {
      'Content-Type': 'application/json',
      'x-base-url': baseUrl,
      'x-api-key': apiKey,
    };
  }

  async function testConnection(baseUrl, apiKey) {
    const res = await fetch('/api/test', {
      method: 'POST',
      headers: headers(baseUrl, apiKey),
      body: '{}',
    });
    return res.json();
  }

  async function fetchModels(baseUrl, apiKey) {
    const res = await fetch('/api/models', {
      method: 'POST',
      headers: headers(baseUrl, apiKey),
      body: '{}',
    });
    return res.json();
  }

  /**
   * Streaming chat. Calls onEvent for every SSE event:
   *   delta | tool_call | tool_result | usage | done | error
   * Throws if the request itself fails (non-200, network).
   */
  async function chatStream({ baseUrl, apiKey, body, onEvent, signal }) {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: headers(baseUrl, apiKey),
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      let errorMsg = `Request failed (HTTP ${res.status})`;
      try {
        const data = await res.json();
        if (data.error) errorMsg = data.error;
      } catch { /* ignore */ }
      throw new Error(errorMsg);
    }
    if (!res.body) throw new Error('No response stream from server');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split('\n\n');
        buffer = parts.pop() || '';
        for (const part of parts) {
          const line = part.split('\n').find((l) => l.startsWith('data:'));
          if (!line) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') { onEvent({ type: 'done' }); continue; }
          try {
            onEvent(JSON.parse(data));
          } catch { /* skip malformed frames */ }
        }
      }
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }

  async function agentRun(baseUrl, apiKey, body) {
    const res = await fetch('/api/agent/run', {
      method: 'POST',
      headers: headers(baseUrl, apiKey),
      body: JSON.stringify(body),
    });
    return res.json();
  }

  async function health() {
    const res = await fetch('/api/health');
    return res.json();
  }

  /**
   * AI video generation. Body: { model, prompt, duration, size }.
   * Resolves to { ok, url, via } or { ok: false, error }.
   */
  async function videoGenerate({ baseUrl, apiKey, model, prompt, duration, size }) {
    const res = await fetch('/api/video', {
      method: 'POST',
      headers: headers(baseUrl, apiKey),
      body: JSON.stringify({ model, prompt, duration, size }),
    });
    let data;
    try {
      data = await res.json();
    } catch {
      return { ok: false, error: `Request failed (HTTP ${res.status})` };
    }
    if (!res.ok || !data.ok) {
      return { ok: false, error: data.error || `Request failed (HTTP ${res.status})` };
    }
    return { ok: true, url: data.url, via: data.via };
  }

  global.API = {
    testConnection,
    fetchModels,
    chatStream,
    agentRun,
    health,
    videoGenerate,
  };
})(window);
