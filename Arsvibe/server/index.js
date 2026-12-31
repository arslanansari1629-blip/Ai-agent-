/**
 * Arsvibe — server entry point.
 *
 * Serves the Arsvibe frontend (public/) and a small JSON/SSE API that
 * proxies OpenAI-compatible providers (default https://bansos.gratis/v1).
 *
 * Configuration (API key, base URL, model) is supplied by the browser on
 * every request via headers; the server never stores credentials.
 */
'use strict';

const path = require('path');
const express = require('express');
const { testConnection, listModels, probeChat } = require('./llm');
const { runAgent } = require('./agent');
const { listSites, saveSite, deleteSite, readSiteFile } = require('./sitebuilder');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const APP_VERSION = '1.0.0';

const app = express();
app.use(express.json({ limit: '10mb' }));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function readConfig(req) {
  const baseUrl = req.headers['x-base-url'] || process.env.LLM_BASE_URL || 'https://bansos.gratis/v1';
  const apiKey = req.headers['x-api-key'] || process.env.LLM_API_KEY || '';
  return { baseUrl: String(baseUrl).trim(), apiKey: String(apiKey).trim() };
}

function requireKey(req, res) {
  const { apiKey } = readConfig(req);
  if (!apiKey) {
    res.status(400).json({ ok: false, error: 'Missing API key. Open Settings and paste your API key first.' });
    return null;
  }
  return apiKey;
}

// ---------------------------------------------------------------------------
// API routes
// ---------------------------------------------------------------------------

app.get('/api/health', (req, res) => {
  res.json({ ok: true, name: 'Arsvibe', version: APP_VERSION, time: new Date().toISOString() });
});

/** Test connectivity + authentication + list models + chat probe. */
app.post('/api/test', async (req, res) => {
  const { baseUrl, apiKey } = readConfig(req);
  if (!apiKey) {
    return res.json({ ok: false, baseUrl, error: 'Missing API key. Paste your API key in Settings and try again.' });
  }
  const result = await testConnection({ baseUrl, apiKey });
  // Free providers sometimes list models but reject chat requests — probe
  // with a minimal completion so the UI can show the real chat status.
  let chat = null;
  if (result.ok && result.models.length) {
    chat = await probeChat({ baseUrl, apiKey, model: result.models[0].id });
    if (!chat.ok) result.ok = false;
  }
  res.json({ ...result, chat });
});

/** Fetch the model list only. */
app.post('/api/models', async (req, res) => {
  const { baseUrl, apiKey } = readConfig(req);
  const key = requireKey(req, res);
  if (!key) return;
  const result = await listModels({ baseUrl, apiKey });
  res.json(result);
});

/**
 * Streaming chat with agent tool loop.
 * Response: text/event-stream with data: {json} lines.
 */
app.post('/api/chat', async (req, res) => {
  const key = requireKey(req, res);
  if (!key) return;

  const { baseUrl } = readConfig(req);
  const {
    model,
    messages,
    system,
    temperature,
    maxTokens,
    toolsEnabled = false,
  } = req.body || {};

  if (!model || typeof model !== 'string') {
    return res.status(400).json({ ok: false, error: 'Missing model. Select or type a model name.' });
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ ok: false, error: 'Missing messages.' });
  }

  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  const send = (obj) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };

  const onEvent = (event) => send(event);

  // If the client disconnects (e.g. Stop button), abort the upstream request.
  // Note: must listen on the response, not the request — req 'close' fires
  // as soon as the request body is fully read, which would abort too early.
  const abort = new AbortController();
  res.on('close', () => { if (!res.writableEnded) abort.abort(); });

  const finalMessages = [];
  if (system && String(system).trim()) {
    finalMessages.push({ role: 'system', content: String(system).trim() });
  }
  for (const m of messages) {
    if (m && m.role && m.content !== undefined) {
      finalMessages.push({ role: m.role, content: m.content });
    }
  }

  const body = {
    model,
    messages: finalMessages,
    temperature: typeof temperature === 'number' ? temperature : 0.7,
  };
  if (maxTokens) body.max_tokens = maxTokens;

  try {
    await runAgent({
      baseUrl,
      apiKey: key,
      model,
      messages: finalMessages,
      toolsEnabled: !!toolsEnabled,
      onEvent,
      stream: true,
      signal: abort.signal,
    });
  } catch (err) {
    // Client aborts are expected (Stop button); don't surface them as errors.
    if (err.name !== 'AbortError' && !res.writableEnded) {
      send({ type: 'error', message: err.message || String(err) });
    }
  } finally {
    if (!res.writableEnded) {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }
});

/** Non-streaming agent run (JSON response) — used by agent test/preview. */
app.post('/api/agent/run', async (req, res) => {
  const key = requireKey(req, res);
  if (!key) return;

  const { baseUrl } = readConfig(req);
  const { model, messages, system, temperature, maxTokens, toolsEnabled = false } = req.body || {};
  if (!model) return res.status(400).json({ ok: false, error: 'Missing model.' });

  const finalMessages = [];
  if (system && String(system).trim()) {
    finalMessages.push({ role: 'system', content: String(system).trim() });
  }
  for (const m of messages || []) {
    if (m && m.role && m.content !== undefined) finalMessages.push({ role: m.role, content: m.content });
  }

  const events = [];
  try {
    const result = await runAgent({
      baseUrl,
      apiKey: key,
      model,
      messages: finalMessages,
      toolsEnabled: !!toolsEnabled,
      stream: false,
      onEvent: (e) => events.push(e),
    });
    const answer = events.filter((e) => e.type === 'delta').map((e) => e.content).join('');
    res.json({ ok: true, answer, events, finishReason: result.finishReason, usage: result.usage });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || String(err) });
  }
});

// ---------------------------------------------------------------------------
// Generated websites (built by the agent's website tools)
// ---------------------------------------------------------------------------
app.get('/api/sites', (req, res) => {
  res.json({ ok: true, sites: listSites() });
});

app.post('/api/sites', (req, res) => {
  const { id, name, description, files } = req.body || {};
  const result = saveSite({ id, name, description, files });
  if (result.ok) res.json({ ok: true, site: result.site });
  else res.status(400).json({ ok: false, error: result.error });
});

app.delete('/api/sites/:id', (req, res) => {
  const ok = deleteSite(req.params.id);
  if (ok) res.json({ ok: true });
  else res.status(404).json({ ok: false, error: 'Site not found.' });
});

// Serve generated sites at /sites/<id>/<path>
app.get('/sites/:id/*', (req, res) => {
  const rel = req.path.slice(`/sites/${req.params.id}/`.length);
  const file = readSiteFile(req.params.id, rel);
  if (!file) return res.status(404).send('Site not found');
  res.type(file.contentType).send(file.content);
});

// ---------------------------------------------------------------------------
// Static frontend + SPA fallback
// ---------------------------------------------------------------------------
app.use(express.static(path.join(__dirname, '..', 'public'), {
  index: 'index.html',
  maxAge: 0,
}));

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// 404 for unknown API routes
app.use('/api', (req, res) => {
  res.status(404).json({ ok: false, error: 'Unknown API route.' });
});

app.listen(PORT, HOST, () => {
  console.log(`Arsvibe v${APP_VERSION} running at http://${HOST}:${PORT}`);
  console.log(`API base default: https://bansos.gratis/v1 (configure in Settings)`);
});
