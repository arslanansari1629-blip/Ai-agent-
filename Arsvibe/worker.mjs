/**
 * Arsvibe — Cloudflare Workers entry point.
 *
 * Implements the same API as server/index.js (Express) for Cloudflare
 * Workers:
 *   GET  /api/health
 *   POST /api/test
 *   POST /api/models
 *   POST /api/chat        (SSE streaming + agent tool loop)
 *   POST /api/agent/run   (non-streaming)
 *
 * All other paths are served from the static assets directory (public/),
 * with single-page-app fallback to index.html.
 *
 * The backend modules (server/llm.js, server/agent.js, server/tools.js) are
 * platform-agnostic: they only use fetch, AbortSignal and TextDecoder, which
 * Workers provide, so the exact same agent logic runs in both environments.
 */
import { testConnection, listModels, probeChat } from './server/llm.js';
import { runAgent } from './server/agent.js';
import { listSites, saveSite, deleteSite, readSiteFile } from './server/sitebuilder.js';

const APP_VERSION = '1.0.0';

function readConfig(request) {
  const baseUrl = request.headers.get('x-base-url') || 'https://bansos.gratis/v1';
  const apiKey = request.headers.get('x-api-key') || '';
  return { baseUrl: String(baseUrl).trim(), apiKey: String(apiKey).trim() };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function requireKey(request) {
  const { apiKey } = readConfig(request);
  if (!apiKey) {
    return { error: jsonResponse({ ok: false, error: 'Missing API key. Open Settings and paste your API key first.' }, 400) };
  }
  return { apiKey };
}

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

function buildMessages(body) {
  const finalMessages = [];
  if (body.system && String(body.system).trim()) {
    finalMessages.push({ role: 'system', content: String(body.system).trim() });
  }
  for (const m of body.messages || []) {
    if (m && m.role && m.content !== undefined) {
      finalMessages.push({ role: m.role, content: m.content });
    }
  }
  return finalMessages;
}

/** POST /api/chat — SSE stream with the agent tool loop. */
async function handleChat(request) {
  const keyResult = requireKey(request);
  if (keyResult.error) return keyResult.error;
  const { apiKey } = keyResult;
  const { baseUrl } = readConfig(request);

  const body = await readJsonBody(request);
  const { model, messages, temperature, maxTokens, toolsEnabled = false } = body;

  if (!model || typeof model !== 'string') {
    return jsonResponse({ ok: false, error: 'Missing model. Select or type a model name.' }, 400);
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    return jsonResponse({ ok: false, error: 'Missing messages.' }, 400);
  }

  const finalMessages = buildMessages(body);

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      const send = (obj) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
      };

      const onEvent = (event) => send(event);

      (async () => {
        try {
          await runAgent({
            baseUrl,
            apiKey,
            model,
            messages: finalMessages,
            toolsEnabled: !!toolsEnabled,
            onEvent,
            stream: true,
            signal: request.signal,
          });
        } catch (err) {
          // Client aborts are expected (Stop button); don't surface them.
          if (err.name !== 'AbortError') {
            send({ type: 'error', message: err.message || String(err) });
          }
        } finally {
          try {
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          } catch {
            // Stream already closed — nothing more to do.
          }
        }
      })();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}

/** POST /api/agent/run — non-streaming JSON response. */
async function handleAgentRun(request) {
  const keyResult = requireKey(request);
  if (keyResult.error) return keyResult.error;
  const { apiKey } = keyResult;
  const { baseUrl } = readConfig(request);

  const body = await readJsonBody(request);
  if (!body.model) {
    return jsonResponse({ ok: false, error: 'Missing model.' }, 400);
  }

  const events = [];
  try {
    const result = await runAgent({
      baseUrl,
      apiKey,
      model: body.model,
      messages: buildMessages(body),
      toolsEnabled: !!body.toolsEnabled,
      stream: false,
      onEvent: (e) => events.push(e),
    });
    const answer = events.filter((e) => e.type === 'delta').map((e) => e.content).join('');
    return jsonResponse({ ok: true, answer, events, finishReason: result.finishReason, usage: result.usage });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message || String(err) }, 500);
  }
}

async function handleApi(request, pathname) {
  if (request.method === 'GET' && pathname === '/api/health') {
    return jsonResponse({ ok: true, name: 'Arsvibe', version: APP_VERSION, time: new Date().toISOString() });
  }

  if (request.method === 'POST' && pathname === '/api/test') {
    const { baseUrl, apiKey } = readConfig(request);
    if (!apiKey) {
      return jsonResponse({ ok: false, baseUrl, error: 'Missing API key. Paste your API key in Settings and try again.' });
    }
    const result = await testConnection({ baseUrl, apiKey });
    // Free providers sometimes list models but reject chat requests — probe
    // with a minimal completion so the UI can show the real chat status.
    let chat = null;
    if (result.ok && result.models.length) {
      chat = await probeChat({ baseUrl, apiKey, model: result.models[0].id });
      if (!chat.ok) result.ok = false;
    }
    return jsonResponse({ ...result, chat });
  }

  if (request.method === 'POST' && pathname === '/api/models') {
    const keyResult = requireKey(request);
    if (keyResult.error) return keyResult.error;
    const { baseUrl } = readConfig(request);
    return jsonResponse(await listModels({ baseUrl, apiKey: keyResult.apiKey }));
  }

  if (request.method === 'POST' && pathname === '/api/chat') {
    return handleChat(request);
  }

  if (request.method === 'POST' && pathname === '/api/agent/run') {
    return handleAgentRun(request);
  }

  // Generated websites (built by the agent)
  if (request.method === 'GET' && pathname === '/api/sites') {
    return jsonResponse({ ok: true, sites: listSites() });
  }

  if (request.method === 'POST' && pathname === '/api/sites') {
    const body = await readJsonBody(request);
    const result = saveSite({
      id: body.id,
      name: body.name,
      description: body.description,
      files: body.files,
    });
    if (result.ok) return jsonResponse({ ok: true, site: result.site });
    return jsonResponse({ ok: false, error: result.error }, 400);
  }

  if (request.method === 'DELETE' && pathname.startsWith('/api/sites/')) {
    const id = pathname.split('/').pop();
    const ok = deleteSite(id);
    if (ok) return jsonResponse({ ok: true });
    return jsonResponse({ ok: false, error: 'Site not found.' }, 404);
  }

  return jsonResponse({ ok: false, error: 'Unknown API route.' }, 404);
}

const worker = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (pathname.startsWith('/api/')) {
      return handleApi(request, pathname);
    }

    // Generated websites — served from the in-memory site store.
    if (pathname.startsWith('/sites/')) {
      const parts = pathname.split('/');
      const siteId = parts[2];
      const rel = parts.slice(3).join('/');
      const file = readSiteFile(siteId, rel);
      if (!file) return new Response('Site not found', { status: 404 });
      return new Response(file.content, {
        status: 200,
        headers: { 'Content-Type': file.contentType },
      });
    }

    // Static frontend. The ASSETS binding serves public/ with SPA fallback
    // to index.html for unmatched non-API paths.
    return env.ASSETS.fetch(request);
  },
};

export default worker;
