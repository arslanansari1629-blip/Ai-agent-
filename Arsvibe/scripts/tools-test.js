/**
 * Tools unit test: exercises the agent tool implementations directly with a
 * mocked global fetch for the network-backed tools (web_search, fetch_url).
 *
 * Usage: node scripts/tools-test.js
 */
'use strict';

const { TOOL_DEFINITIONS, executeTool, evalExpr } = require('../server/tools');

let failures = 0;
function check(name, ok, detail) {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

// ---------------------------------------------------------------------------
// Mock global fetch for network-backed tools
// ---------------------------------------------------------------------------
const fetchCalls = [];
let retryAttempt = 0;
global.fetch = async (url, init) => {
  fetchCalls.push({ url: String(url), init });
  if (String(url).includes('api.duckduckgo.com')) {
    // Retry test: first call fails with 429, second succeeds.
    if (String(url).includes('retry-test') && retryAttempt === 0) {
      retryAttempt += 1;
      return new Response('{"error":"rate limited"}', { status: 429, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      AbstractText: 'Arsvibe is an advanced AI agent platform.',
      AbstractURL: 'https://example.com/arsvibe',
      RelatedTopics: [
        { Text: 'Arsvibe - an AI agent with tools.' },
        { Text: 'Agent - a system that acts autonomously.' },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (String(url).includes('example.com/page')) {
    return new Response('<html><head><style>x</style><script>bad()</script></head><body><h1>Hello</h1><p>World text</p></body></html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    });
  }
  return new Response('{"error":"not found"}', { status: 404, headers: { 'Content-Type': 'application/json' } });
};

async function main() {
  // --- tool definitions ----------------------------------------------------
  const names = TOOL_DEFINITIONS.map((t) => t.function.name);
  check('tool definitions include all 5 tools',
    names.length === 5 && ['calculator', 'get_current_datetime', 'web_search', 'fetch_url', 'memory']
      .every((n) => names.includes(n)),
    names.join(', '));

  // --- calculator ---------------------------------------------------------
  const calc = await executeTool('calculator', JSON.stringify({ expression: '(21 * 2) + 19' }));
  check('calculator evaluates expression', calc.includes('= 61'), calc);
  const calcFn = await executeTool('calculator', JSON.stringify({ expression: 'sqrt(2) * 2' }));
  check('calculator supports functions', calcFn.includes('2.828'), calcFn);

  // --- calculator errors --------------------------------------------------
  const calcErr = await executeTool('calculator', JSON.stringify({ expression: '2 +' }));
  check('calculator reports parse errors', calcErr.startsWith('Tool error:'), calcErr);

  // --- evalExpr sanity -----------------------------------------------------
  check('evalExpr parses expressions', evalExpr('1 + 2 * 3') === 7);
  check('evalExpr rejects unknown names', (() => {
    try { evalExpr('foo + 1'); return false; } catch { return true; }
  })());

  // --- datetime -----------------------------------------------------------
  const dt = await executeTool('get_current_datetime', '{}');
  check('datetime returns ISO + timezone', dt.includes('ISO (UTC):') && dt.includes('Timezone:'), dt.split('\n')[1]);

  // --- memory -------------------------------------------------------------
  const mem1 = await executeTool('memory', JSON.stringify({ action: 'save', note: 'remember this' }));
  check('memory save works', mem1.includes('Saved note'), mem1);
  const mem2 = await executeTool('memory', JSON.stringify({ action: 'get' }));
  check('memory get returns saved note', mem2.includes('remember this'), mem2);
  const mem3 = await executeTool('memory', JSON.stringify({ action: 'delete' }));
  check('memory delete works', mem3.includes('Cleared'), mem3);
  const mem4 = await executeTool('memory', JSON.stringify({ action: 'get' }));
  check('memory empty after delete', mem4.includes('empty'), mem4);

  // --- web_search ---------------------------------------------------------
  const search = await executeTool('web_search', JSON.stringify({ query: 'arsvibe ai agent' }));
  check('web_search returns abstract', search.includes('Arsvibe is an advanced AI agent platform'), search.slice(0, 60));
  check('web_search returns top results', search.includes('Top results'), '');
  check('web_search called DDG API', fetchCalls.some((c) => c.url.includes('api.duckduckgo.com')));

  const searchEmpty = await executeTool('web_search', JSON.stringify({ query: '' }));
  check('web_search validates query', searchEmpty.startsWith('Tool error:'), searchEmpty);

  // --- fetch_url ---------------------------------------------------------
  const page = await executeTool('fetch_url', JSON.stringify({ url: 'https://example.com/page' }));
  check('fetch_url strips HTML tags', page.includes('Hello') && page.includes('World text') && !page.includes('<h1>'), page.slice(0, 60));
  check('fetch_url strips script/style', !page.includes('bad()') && !page.includes('<style>'), '');

  const badUrl = await executeTool('fetch_url', JSON.stringify({ url: 'ftp://nope' }));
  check('fetch_url validates protocol', badUrl.startsWith('Tool error:'), badUrl);

  const httpErr = await executeTool('fetch_url', JSON.stringify({ url: 'https://example.com/missing' }));
  check('fetch_url surfaces HTTP errors', httpErr.includes('HTTP 404'), httpErr);

  // --- unknown tool / bad JSON --------------------------------------------
  const unknown = await executeTool('nonexistent_tool', '{}');
  check('unknown tool returns message', unknown.includes('Unknown tool'), unknown);
  const badJson = await executeTool('calculator', '{not json');
  check('bad tool args handled gracefully', badJson.startsWith('Tool error:'), badJson);

  // --- retry on transient failure -----------------------------------------
  const retried = await executeTool('web_search', JSON.stringify({ query: 'retry-test' }));
  check('web_search retries on 429 and succeeds', retried.includes('Abstract'), retried.slice(0, 50));

  console.log(failures === 0 ? '\nAll tool tests passed ✓' : `\n${failures} test(s) FAILED ✗`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Tool test crashed:', err);
  process.exit(1);
});
