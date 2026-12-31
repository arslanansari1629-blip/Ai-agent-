/**
 * Mock OpenAI-compatible server for local testing of Arsvibe.
 *
 * Implements:
 *   GET  /v1/models
 *   POST /v1/chat/completions   (streaming SSE + tool calls + reasoning)
 *
 * Behavior: if the request includes tool definitions and the messages do not
 * yet contain tool results, the model "calls" the calculator tool with
 * (21 * 2) + 19. If the user message contains "parallel", it issues two
 * tool calls at once (calculator + get_current_datetime). Otherwise it
 * streams a canned answer, including a reasoning_content prelude.
 *
 * Usage: node scripts/mock-llm.js [port]
 */
'use strict';

const http = require('http');

const PORT = parseInt(process.argv[2] || '9100', 10);

const MODELS = [
  { id: 'arsvibe', name: 'Arsvibe' },
  { id: 'gpt-4o-mini', name: 'GPT-4o mini' },
  { id: 'gpt-4o', name: 'GPT-4o' },
  { id: 'deepseek-chat', name: 'DeepSeek Chat' },
  { id: 'llama-3.1-8b', name: 'Llama 3.1 8B' },
  { id: 'qwen2.5-7b', name: 'Qwen2.5 7B' },
];

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
  });
}

function sse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function lastUserText(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && messages[i].content) return String(messages[i].content);
  }
  return '';
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/v1/models') {
    // Require an API key to mimic auth
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ')) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'Missing API key' } }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ data: MODELS, object: 'list' }));
  }

  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    const body = await readBody(req);
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    const hasToolResults = (body.messages || []).some((m) => m.role === 'tool');
    const wantsParallel = lastUserText(body.messages).toLowerCase().includes('parallel');

    // Mock "provider that rejects streaming": when the client sends
    // x-mock-no-stream: 1 with stream:true, respond with an error so the
    // client's streaming→non-streaming fallback can be exercised.
    if (body.stream === true && req.headers['x-mock-no-stream'] === '1') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'streaming is not supported by this provider' } }));
    }

    // Non-streaming response
    if (body.stream === false) {
      if (hasTools && !hasToolResults) {
        const calls = wantsParallel
          ? [
              {
                id: 'call_mock_1',
                type: 'function',
                function: { name: 'calculator', arguments: JSON.stringify({ expression: '(21 * 2) + 19' }) },
              },
              {
                id: 'call_mock_2',
                type: 'function',
                function: { name: 'get_current_datetime', arguments: '{}' },
              },
            ]
          : [
              {
                id: 'call_mock_1',
                type: 'function',
                function: { name: 'calculator', arguments: JSON.stringify({ expression: '(21 * 2) + 19' }) },
              },
            ];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          id: 'chatcmpl-mock',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: null, tool_calls: calls },
            finish_reason: 'tool_calls',
          }],
          usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
        }));
      }
      const answer = hasToolResults
        ? 'The calculator tool computed the result for you: (21 * 2) + 19 = 61. So the final answer is 61.'
        : 'Hello from Arsvibe! This is a simulated response from the mock LLM server.';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        id: 'chatcmpl-mock',
        choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 20, total_tokens: 32 },
      }));
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
    });

    if (hasTools && !hasToolResults) {
      // Request tool call(s) — with reasoning_content prelude.
      sse(res, {
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { reasoning_content: 'Let me think: the user wants a calculation, so I should use the calculator tool.' }, finish_reason: null }],
      });
      const calls = wantsParallel
        ? [
            { index: 0, id: 'call_mock_1', type: 'function', function: { name: 'calculator', arguments: JSON.stringify({ expression: '(21 * 2) + 19' }) } },
            { index: 1, id: 'call_mock_2', type: 'function', function: { name: 'get_current_datetime', arguments: '{}' } },
          ]
        : [
            { index: 0, id: 'call_mock_1', type: 'function', function: { name: 'calculator', arguments: JSON.stringify({ expression: '(21 * 2) + 19' }) } },
          ];
      sse(res, {
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { tool_calls: calls }, finish_reason: null }],
      });
      sse(res, {
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
      });
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    // Final answer — stream word by word, with a reasoning prelude.
    const answer = hasToolResults
      ? 'The calculator tool computed the result for you: (21 * 2) + 19 = 61. So the final answer is 61.'
      : 'Hello from Arsvibe! This is a simulated streaming response from the mock LLM server. Configuration and tool-calling are working end to end.';
    sse(res, {
      id: 'chatcmpl-mock',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { reasoning_content: 'Thinking through the request and preparing a clear answer.' }, finish_reason: null }],
    });
    const words = answer.split(' ');
    for (let i = 0; i < words.length; i++) {
      sse(res, {
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { content: words[i] + (i < words.length - 1 ? ' ' : '') }, finish_reason: null }],
      });
    }
    sse(res, {
      id: 'chatcmpl-mock',
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: words.length, total_tokens: 12 + words.length },
    });
    res.write('data: [DONE]\n\n');
    return res.end();
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'Not found' } }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Mock LLM server on http://0.0.0.0:${PORT}/v1 (models: ${MODELS.map((m) => m.id).join(', ')})`);
});
