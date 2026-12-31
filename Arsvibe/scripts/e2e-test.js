/**
 * End-to-end test: starts the mock LLM server, starts the Arsvibe server,
 * then exercises /api/health, /api/test, /api/chat (streaming, with and
 * without tools) and /api/agent/run.
 *
 * Usage: node scripts/e2e-test.js
 */
'use strict';

const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MOCK_PORT = 9100;
const APP_PORT = 9200;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const CONFIG = {
  'x-base-url': `http://127.0.0.1:${MOCK_PORT}/v1`,
  'x-api-key': 'test-key',
  'Content-Type': 'application/json',
};

let failures = 0;
function check(name, ok, detail) {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

async function waitFor(url, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      // Any HTTP response (even 401) means the server is listening.
      if (res.status) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Server did not come up: ${url}`);
}

async function readSse(res) {
  const text = await res.text();
  const events = [];
  for (const part of text.split('\n\n')) {
    const line = part.split('\n').find((l) => l.startsWith('data:'));
    if (!line) continue;
    const data = line.slice(5).trim();
    if (data === '[DONE]') continue;
    try { events.push(JSON.parse(data)); } catch { /* ignore */ }
  }
  return events;
}

async function main() {
  const mock = spawn('node', [path.join(__dirname, 'mock-llm.js'), String(MOCK_PORT)], {
    cwd: ROOT, stdio: 'inherit',
  });
  const app = spawn('node', [path.join(__dirname, '..', 'server', 'index.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(APP_PORT) },
    stdio: 'inherit',
  });

  try {
    await waitFor(`http://127.0.0.1:${MOCK_PORT}/v1/models`);
    await waitFor(`${BASE}/api/health`);

    // 1. health
    const health = await (await fetch(`${BASE}/api/health`)).json();
    check('GET /api/health', health.ok === true, health.name);

    // 2. test connection (includes chat probe)
    const test = await (await fetch(`${BASE}/api/test`, {
      method: 'POST', headers: CONFIG, body: '{}',
    })).json();
    check('POST /api/test connects & lists models',
      test.ok === true && test.modelCount >= 4,
      `${test.modelCount} models, ${test.latencyMs}ms`);
    check('test connection probes chat completion',
      test.chat && test.chat.ok === true,
      test.chat ? (test.chat.content || test.chat.error) : 'no chat probe');

    // 2b. streaming fallback: provider rejects stream:true → client falls
    // back to a non-streaming completion and still returns the answer.
    let res = await fetch(`${BASE}/api/chat`, {
      method: 'POST',
      headers: { ...CONFIG, 'x-mock-no-stream': '1' },
      body: JSON.stringify({
        model: 'arsvibe',
        messages: [{ role: 'user', content: 'Hello fallback' }],
      }),
    });
    let events = await readSse(res);
    const fallbackDeltas = events.filter((e) => e.type === 'delta').map((e) => e.content).join('');
    check('streaming fallback to non-streaming works',
      fallbackDeltas.includes('Hello from Arsvibe'), fallbackDeltas.slice(0, 60));

    // 3. chat streaming without tools
    res = await fetch(`${BASE}/api/chat`, {
      method: 'POST',
      headers: CONFIG,
      body: JSON.stringify({
        model: 'arsvibe',
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    });
    check('POST /api/chat streams SSE', res.headers.get('content-type').includes('text/event-stream'));
    events = await readSse(res);
    const deltas = events.filter((e) => e.type === 'delta').map((e) => e.content).join('');
    check('chat streams text answer', deltas.includes('Hello from Arsvibe'), deltas.slice(0, 60));

    // 4. chat with tools → tool loop
    res = await fetch(`${BASE}/api/chat`, {
      method: 'POST',
      headers: CONFIG,
      body: JSON.stringify({
        model: 'arsvibe',
        messages: [{ role: 'user', content: 'What is (21*2)+19?' }],
        toolsEnabled: true,
      }),
    });
    events = await readSse(res);
    const toolCalls = events.filter((e) => e.type === 'tool_call');
    const toolResults = events.filter((e) => e.type === 'tool_result');
    const answer = events.filter((e) => e.type === 'delta').map((e) => e.content).join('');
    check('tool call emitted', toolCalls.length === 1 && toolCalls[0].name === 'calculator',
      JSON.stringify(toolCalls[0]?.arguments));
    check('tool result emitted', toolResults.length === 1, toolResults[0]?.content);
    check('final answer uses tool result (=61)', answer.includes('61'), answer.slice(0, 80));
    check('usage event emitted', events.some((e) => e.type === 'usage'));

    // 5. non-streaming agent run
    const run = await (await fetch(`${BASE}/api/agent/run`, {
      method: 'POST',
      headers: CONFIG,
      body: JSON.stringify({
        model: 'arsvibe',
        messages: [{ role: 'user', content: 'Compute (21*2)+19' }],
        toolsEnabled: true,
      }),
    })).json();
    check('POST /api/agent/run (non-streaming)', run.ok === true && run.answer.includes('61'),
      (run.answer || '').slice(0, 60));

    // 5b. reasoning stream: mock emits reasoning_content before the answer
    res = await fetch(`${BASE}/api/chat`, {
      method: 'POST',
      headers: CONFIG,
      body: JSON.stringify({
        model: 'arsvibe',
        messages: [{ role: 'user', content: 'Hello reasoning' }],
      }),
    });
    events = await readSse(res);
    const reasoning = events.filter((e) => e.type === 'reasoning').map((e) => e.content).join('');
    check('reasoning events streamed', reasoning.includes('Thinking through'), reasoning.slice(0, 60));

    // 5c. parallel tool calls — user message with "parallel" makes the mock
    // issue two tool calls at once; the agent must execute both.
    res = await fetch(`${BASE}/api/chat`, {
      method: 'POST',
      headers: CONFIG,
      body: JSON.stringify({
        model: 'arsvibe',
        messages: [{ role: 'user', content: 'Please run these in parallel' }],
        toolsEnabled: true,
      }),
    });
    events = await readSse(res);
    const parallelCalls = events.filter((e) => e.type === 'tool_call');
    const parallelResults = events.filter((e) => e.type === 'tool_result');
    check('parallel tool calls executed (2 calls)',
      parallelCalls.length === 2 && parallelResults.length === 2,
      `${parallelCalls.length} calls, ${parallelResults.length} results`);

    // 5d. website building: POST /api/sites saves, GET /api/sites lists,
    // GET /sites/<id>/ serves the built site.
    const saveRes = await fetch(`${BASE}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Test Portfolio',
        description: 'A test site',
        files: {
          'index.html': '<!DOCTYPE html><html><body><h1>Test Portfolio</h1></body></html>',
          'style.css': 'body { font-family: sans-serif; }',
        },
      }),
    });
    const saveData = await saveRes.json();
    check('POST /api/sites saves a built site',
      saveData.ok === true && /^site_/.test(saveData.site.id),
      saveData.site ? saveData.site.name : saveData.error);

    const listData = await (await fetch(`${BASE}/api/sites`)).json();
    check('GET /api/sites lists built sites',
      listData.ok === true && listData.sites.some((s) => s.id === saveData.site.id),
      `${listData.sites.length} sites`);

    const served = await fetch(`${BASE}/sites/${saveData.site.id}/`);
    const servedHtml = await served.text();
    check('built site is served at /sites/<id>/',
      served.status === 200 && servedHtml.includes('Test Portfolio'),
      `HTTP ${served.status}`);

    const delData = await (await fetch(`${BASE}/api/sites/${saveData.site.id}`, { method: 'DELETE' })).json();
    check('DELETE /api/sites/:id removes a site', delData.ok === true);

    const gone = await fetch(`${BASE}/sites/${saveData.site.id}/`);
    check('deleted site returns 404', gone.status === 404);

    // 6. error paths
    const noKey = await fetch(`${BASE}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-base-url': CONFIG['x-base-url'] },
      body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
    });
    check('missing API key rejected', noKey.status === 400);

    const badModel = await (await fetch(`${BASE}/api/chat`, {
      method: 'POST',
      headers: CONFIG,
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    })).json();
    check('missing model rejected', badModel.ok === false);
  } catch (err) {
    console.error('E2E test crashed:', err);
    failures++;
  } finally {
    mock.kill();
    app.kill();
  }

  console.log(failures === 0 ? '\nAll E2E tests passed ✓' : `\n${failures} test(s) FAILED ✗`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
