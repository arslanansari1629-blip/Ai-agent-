/**
 * Tests the Cloudflare Workers entry (worker.js) locally.
 *
 * Starts the mock LLM server, then invokes worker.fetch() directly with a
 * mock ASSETS binding that serves public/ — the same way Cloudflare does.
 *
 * Usage: node scripts/worker-test.js
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MOCK_PORT = 9100;
const BASE = 'http://127.0.0.1:9200';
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

// --- Mock ASSETS binding: serves files from public/ ------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const assets = {
  async fetch(request) {
    const url = new URL(request.url);
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    const filePath = path.join(ROOT, 'public', rel);
    const resolved = path.resolve(filePath);
    if (!resolved.startsWith(path.join(ROOT, 'public'))) {
      return new Response('Forbidden', { status: 403 });
    }
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      const ext = path.extname(resolved).toLowerCase();
      return new Response(fs.readFileSync(resolved), {
        status: 200,
        headers: { 'Content-Type': MIME[ext] || 'application/octet-stream' },
      });
    }
    // SPA fallback: serve index.html for unknown non-API paths
    const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'));
    return new Response(indexHtml, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  },
};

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

  try {
    // Wait for mock LLM
    const start = Date.now();
    while (Date.now() - start < 8000) {
      try {
        const res = await fetch(`http://127.0.0.1:${MOCK_PORT}/v1/models`);
        if (res.status) break;
      } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 250));
    }

    const workerModule = await import(path.join(ROOT, 'worker.mjs'));
    const workerFetch = workerModule.default.fetch;
    const env = { ASSETS: assets };
    const call = (pathname, init) =>
      workerFetch(new Request(`${BASE}${pathname}`, init), env);

    // 1. health
    const health = await (await call('/api/health')).json();
    check('GET /api/health', health.ok === true, health.name);

    // 2. test connection (includes chat probe)
    const test = await (await call('/api/test', { method: 'POST', headers: CONFIG, body: '{}' })).json();
    check('POST /api/test connects & lists models',
      test.ok === true && test.modelCount >= 4, `${test.modelCount} models, ${test.latencyMs}ms`);
    check('test connection probes chat completion',
      test.chat && test.chat.ok === true,
      test.chat ? (test.chat.content || test.chat.error) : 'no chat probe');

    // 2b. streaming fallback: provider rejects stream:true → client falls
    // back to a non-streaming completion and still returns the answer.
    let res = await call('/api/chat', {
      method: 'POST',
      headers: { ...CONFIG, 'x-mock-no-stream': '1' },
      body: JSON.stringify({ model: 'arsvibe', messages: [{ role: 'user', content: 'Hello fallback' }] }),
    });
    let events = await readSse(res);
    const fallbackDeltas = events.filter((e) => e.type === 'delta').map((e) => e.content).join('');
    check('streaming fallback to non-streaming works',
      fallbackDeltas.includes('Hello from Arsvibe'), fallbackDeltas.slice(0, 60));

    // 3. models
    const models = await (await call('/api/models', { method: 'POST', headers: CONFIG, body: '{}' })).json();
    check('POST /api/models', models.ok === true && models.models.length >= 4, `${models.models.length} models`);

    // 4. chat streaming without tools
    res = await call('/api/chat', {
      method: 'POST', headers: CONFIG,
      body: JSON.stringify({ model: 'arsvibe', messages: [{ role: 'user', content: 'Hello' }] }),
    });
    check('POST /api/chat streams SSE', res.headers.get('content-type').includes('text/event-stream'));
    events = await readSse(res);
    const deltas = events.filter((e) => e.type === 'delta').map((e) => e.content).join('');
    check('chat streams text answer', deltas.includes('Hello from Arsvibe'), deltas.slice(0, 60));

    // 5. chat with tools → tool loop
    res = await call('/api/chat', {
      method: 'POST', headers: CONFIG,
      body: JSON.stringify({ model: 'arsvibe', messages: [{ role: 'user', content: 'What is (21*2)+19?' }], toolsEnabled: true }),
    });
    events = await readSse(res);
    const toolCalls = events.filter((e) => e.type === 'tool_call');
    const toolResults = events.filter((e) => e.type === 'tool_result');
    const answer = events.filter((e) => e.type === 'delta').map((e) => e.content).join('');
    check('tool call emitted', toolCalls.length === 1 && toolCalls[0].name === 'calculator',
      JSON.stringify(toolCalls[0]?.arguments));
    check('tool result emitted', toolResults.length === 1, toolResults[0]?.content);
    check('final answer uses tool result (=61)', answer.includes('61'), answer.slice(0, 80));

    // 6. non-streaming agent run
    const run = await (await call('/api/agent/run', {
      method: 'POST', headers: CONFIG,
      body: JSON.stringify({ model: 'arsvibe', messages: [{ role: 'user', content: 'Compute (21*2)+19' }], toolsEnabled: true }),
    })).json();
    check('POST /api/agent/run (non-streaming)', run.ok === true && run.answer.includes('61'),
      (run.answer || '').slice(0, 60));

    // 6b. website building on the Worker entry
    const siteSave = await call('/api/sites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Worker Built Site',
        files: { 'index.html': '<!DOCTYPE html><html><body><h1>Worker Built Site</h1></body></html>' },
      }),
    });
    const siteSaveData = await siteSave.json();
    check('POST /api/sites saves a built site',
      siteSaveData.ok === true && /^site_/.test(siteSaveData.site.id),
      siteSaveData.site ? siteSaveData.site.name : siteSaveData.error);

    const siteList = await (await call('/api/sites')).json();
    check('GET /api/sites lists built sites',
      siteList.ok === true && siteList.sites.some((s) => s.id === siteSaveData.site.id));

    const siteServed = await call(`/sites/${siteSaveData.site.id}/`);
    const siteHtml = await siteServed.text();
    check('built site served at /sites/<id>/',
      siteServed.status === 200 && siteHtml.includes('Worker Built Site'));

    // 7. error paths
    const noKey = await call('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-base-url': CONFIG['x-base-url'] },
      body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
    });
    check('missing API key rejected', noKey.status === 400);

    const badModel = await (await call('/api/chat', {
      method: 'POST', headers: CONFIG,
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    })).json();
    check('missing model rejected', badModel.ok === false);

    // 8. static assets
    const idx = await call('/');
    const idxHtml = await idx.text();
    check('static index.html served', idx.status === 200 && idxHtml.includes('Arsvibe'));

    const css = await call('/css/style.css');
    check('static css served', css.status === 200 && (css.headers.get('content-type') || '').includes('text/css'));

    const vendor = await call('/vendor/prism.js');
    check('static vendor asset served', vendor.status === 200);

    const spa = await call('/some/spa/route');
    const spaHtml = await spa.text();
    check('SPA fallback serves index.html', spa.status === 200 && spaHtml.includes('Arsvibe'));

    // 9. unknown API route → 404 JSON
    const unknown = await call('/api/nope', { method: 'POST', headers: CONFIG, body: '{}' });
    check('unknown API route 404', unknown.status === 404);
  } catch (err) {
    console.error('Worker test crashed:', err);
    failures++;
  } finally {
    mock.kill();
  }

  console.log(failures === 0 ? '\nAll Worker tests passed ✓' : `\n${failures} test(s) FAILED ✗`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
