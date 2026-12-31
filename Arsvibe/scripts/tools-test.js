/**
 * Tools unit test: exercises the agent tool implementations directly with a
 * mocked global fetch for the network-backed tools (web_search, fetch_url).
 *
 * Usage: node scripts/tools-test.js
 */
'use strict';

const { TOOL_DEFINITIONS, executeTool, evalExpr } = require('../server/tools');
const { deleteSite } = require('../server/sitebuilder');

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
  check('tool definitions include all 18 tools',
    names.length === 18 && ['calculator', 'get_current_datetime', 'web_search', 'fetch_url', 'build_website', 'edit_website', 'list_websites', 'memory', 'get_weather', 'convert_units', 'text_stats', 'sentiment_analysis', 'date_calculator', 'json_format', 'password_generator', 'color_convert', 'base_convert', 'loan_calculator']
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

  // --- website building ---------------------------------------------------
  const built = await executeTool('build_website', JSON.stringify({
    name: 'Test Agency Site',
    description: 'Agency landing page',
    files: {
      'index.html': '<!DOCTYPE html><html><body><h1>Agency</h1></body></html>',
      'style.css': 'body { margin: 0; }',
    },
  }));
  check('build_website saves a site', built.includes('built successfully') && built.includes('/sites/'), built.slice(0, 80));

  const siteId = built.match(/site_[a-z0-9_]+/)?.[0];
  check('build_website returns a site id', !!siteId, siteId);

  const listed = await executeTool('list_websites', '{}');
  check('list_websites shows built sites', listed.includes('Test Agency Site') && listed.includes(siteId), listed.slice(0, 80));

  const edited = await executeTool('edit_website', JSON.stringify({
    id: siteId,
    files: { 'index.html': '<!DOCTYPE html><html><body><h1>Agency v2</h1></body></html>' },
  }));
  check('edit_website updates a site', edited.includes('updated') && edited.includes(siteId), edited.slice(0, 80));

  const buildErr = await executeTool('build_website', JSON.stringify({ name: 'No files' }));
  check('build_website validates files', buildErr.startsWith('Tool error:'), buildErr);

  if (siteId) deleteSite(siteId);
  const afterDelete = await executeTool('list_websites', '{}');
  check('site cleanup (delete)', !afterDelete.includes(siteId), afterDelete.slice(0, 60));

  // --- new advanced tools ---------------------------------------------------
  const unitConv = await executeTool('convert_units', JSON.stringify({ value: 10, from: 'km', to: 'mi' }));
  check('convert_units length', unitConv.includes('6.213712') && unitConv.includes('mi'), unitConv);

  const tempConv = await executeTool('convert_units', JSON.stringify({ value: 100, from: 'c', to: 'f' }));
  check('convert_units temperature', tempConv.includes('212'), tempConv);

  const stats = await executeTool('text_stats', JSON.stringify({ text: 'Hello world. This is a test.' }));
  check('text_stats reports word count', stats.includes('Words: 6'), stats.slice(0, 60));

  const sentiment = await executeTool('sentiment_analysis', JSON.stringify({ text: 'I love this, it is great and wonderful' }));
  check('sentiment_analysis detects positive', sentiment.includes('positive'), sentiment.slice(0, 60));

  const dateCalc = await executeTool('date_calculator', JSON.stringify({ action: 'add', date: '2026-12-31', days: 7 }));
  check('date_calculator adds days', dateCalc.includes('2027-01-07'), dateCalc.slice(0, 60));

  const jsonFmt = await executeTool('json_format', JSON.stringify({ text: '{"a":1,"b":2}' }));
  check('json_format pretty prints', jsonFmt.includes('"a": 1'), jsonFmt.slice(0, 60));

  const jsonBad = await executeTool('json_format', JSON.stringify({ text: 'not json' }));
  check('json_format rejects invalid', jsonBad.startsWith('Tool error:'), jsonBad);

  const pwd = await executeTool('password_generator', JSON.stringify({ length: 12 }));
  check('password_generator produces 12 chars', /Generated password \(12 chars\):\n.{12}$/.test(pwd), pwd.slice(0, 50));

  const color = await executeTool('color_convert', JSON.stringify({ color: '#7c5cff', target: 'rgb' }));
  check('color_convert hex to rgb', color.includes('rgb(124, 92, 255)'), color);

  const base = await executeTool('base_convert', JSON.stringify({ value: '255', from_base: 10, to_base: 16 }));
  check('base_convert decimal to hex', base.includes('ff'), base);

  const loan = await executeTool('loan_calculator', JSON.stringify({ principal: 200000, annual_rate: 7, years: 30 }));
  check('loan_calculator computes payment', loan.includes('Monthly payment'), loan.slice(0, 60));

  console.log(failures === 0 ? '\nAll tool tests passed ✓' : `\n${failures} test(s) FAILED ✗`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Tool test crashed:', err);
  process.exit(1);
});
