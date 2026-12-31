/**
 * Arsvibe — local agent tools.
 *
 * These are deterministic, network-backed tools the agent can call during a
 * conversation (OpenAI-compatible function calling). They are executed
 * server-side so the model never needs direct network access.
 *
 * All implementations are async — network-backed tools (web search, page
 * fetch) resolve asynchronously, and local tools resolve immediately.
 *
 * The website tools (build_website, edit_website, list_websites) let the
 * agent build entire static websites, served at /sites/<id>/.
 */
'use strict';

const { saveSite, listSites, deleteSite: deleteSiteStore } = require('./sitebuilder');

// ---------------------------------------------------------------------------
// In-memory scratchpad memory, keyed by conversation id.
// ---------------------------------------------------------------------------
const memoryStore = new Map();

function getMemory(memoryKey) {
  if (!memoryKey) return null;
  if (!memoryStore.has(memoryKey)) memoryStore.set(memoryKey, []);
  return memoryStore.get(memoryKey);
}

// ---------------------------------------------------------------------------
// Safe math expression evaluator — a small recursive-descent parser.
// No eval / Function usage — fully sandboxed.
//
// grammar:
//   expr    := term (('+'|'-') term)*
//   term    := factor (('*'|'/'|'%') factor)*
//   factor  := unary ('^' factor)?        (right associative)
//   unary   := ('-'|'+') unary | primary
//   primary := number | constant | func '(' args ')' | '(' expr ')'
// ---------------------------------------------------------------------------
const FUNCTIONS = {
  sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs,
  sin: Math.sin, cos: Math.cos, tan: Math.tan,
  asin: Math.asin, acos: Math.acos, atan: Math.atan,
  atan2: (a, b) => Math.atan2(a, b),
  log: Math.log, ln: Math.log, log10: Math.log10,
  exp: Math.exp,
  round: (x, d = 0) => { const p = 10 ** d; return Math.round(x * p) / p; },
  floor: Math.floor, ceil: Math.ceil,
  min: Math.min, max: Math.max,
  sign: Math.sign,
};

const CONSTANTS = { pi: Math.PI, e: Math.E, tau: Math.PI * 2 };

const TOKEN_RE =
  /\s*(?:(?<num>[0-9]*\.?[0-9]+(?:[eE][+-]?[0-9]+)?)|(?<name>[A-Za-z_][A-Za-z0-9_]*)|(?<op>[()+\-*/%^,]))/g;

function tokenizeExpr(expr) {
  const tokens = [];
  TOKEN_RE.lastIndex = 0;
  let m;
  let consumed = 0;
  while ((m = TOKEN_RE.exec(expr)) !== null) {
    const gap = expr.slice(consumed, m.index).replace(/\s/g, '');
    if (gap !== '') throw new Error(`Unexpected character in expression: "${gap}"`);
    consumed = TOKEN_RE.lastIndex;
    if (m.groups.num !== undefined) tokens.push({ type: 'num', value: parseFloat(m.groups.num) });
    else if (m.groups.name !== undefined) tokens.push({ type: 'name', value: m.groups.name });
    else if (m.groups.op !== undefined) tokens.push({ type: 'op', value: m.groups.op });
  }
  const tail = expr.slice(consumed).replace(/\s/g, '');
  if (tail !== '') throw new Error(`Unexpected character in expression: "${tail}"`);
  return tokens;
}

class Parser {
  constructor(tokens) { this.tokens = tokens; this.i = 0; }

  peek() { return this.tokens[this.i]; }
  next() { return this.tokens[this.i++]; }

  parseExpr() {
    let left = this.parseTerm();
    while (this.peek() && this.peek().type === 'op' && (this.peek().value === '+' || this.peek().value === '-')) {
      const op = this.next().value;
      const right = this.parseTerm();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  parseTerm() {
    let left = this.parseFactor();
    while (this.peek() && this.peek().type === 'op' && ['*', '/', '%'].includes(this.peek().value)) {
      const op = this.next().value;
      const right = this.parseFactor();
      if (op === '*') left = left * right;
      else if (op === '/') left = left / right;
      else left = left % right;
    }
    return left;
  }

  parseFactor() {
    const base = this.parseUnary();
    if (this.peek() && this.peek().type === 'op' && this.peek().value === '^') {
      this.next();
      return base ** this.parseFactor(); // right associative
    }
    return base;
  }

  parseUnary() {
    const tok = this.peek();
    if (tok && tok.type === 'op' && (tok.value === '-' || tok.value === '+')) {
      this.next();
      const v = this.parseUnary();
      return tok.value === '-' ? -v : v;
    }
    return this.parsePrimary();
  }

  parsePrimary() {
    const tok = this.next();
    if (!tok) throw new Error('Unexpected end of expression');
    if (tok.type === 'num') return tok.value;
    if (tok.type === 'op' && tok.value === '(') {
      const v = this.parseExpr();
      const close = this.next();
      if (!close || close.type !== 'op' || close.value !== ')') throw new Error('Missing closing parenthesis');
      return v;
    }
    if (tok.type === 'name') {
      const name = tok.value.toLowerCase();
      if (name in CONSTANTS) return CONSTANTS[name];
      if (FUNCTIONS[name]) {
        const open = this.next();
        if (!open || open.type !== 'op' || open.value !== '(') throw new Error(`Function "${tok.value}" must be called with parentheses`);
        const args = [this.parseExpr()];
        while (this.peek() && this.peek().type === 'op' && this.peek().value === ',') {
          this.next();
          args.push(this.parseExpr());
        }
        const close = this.next();
        if (!close || close.type !== 'op' || close.value !== ')') throw new Error(`Missing closing parenthesis in call to "${tok.value}"`);
        const val = FUNCTIONS[name](...args);
        if (Number.isNaN(val)) throw new Error(`Function "${name}" produced NaN`);
        return val;
      }
      throw new Error(`Unknown name: "${tok.value}"`);
    }
    throw new Error(`Unexpected token: "${tok.value ?? 'end'}"`);
  }
}

function evalExpr(expr) {
  const tokens = tokenizeExpr(expr);
  if (!tokens.length) throw new Error('Empty expression');
  return new Parser(tokens).parseExpr();
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

function toolCalculator(args) {
  const expression = String(args.expression || '').trim();
  const result = evalExpr(expression);
  return `Result: ${expression} = ${result}`;
}

function toolGetDateTime(args) {
  const now = new Date();
  const timezone = args && args.timezone ? String(args.timezone) : undefined;
  let tzInfo;
  try {
    const tz = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    tzInfo = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'long' })
      .formatToParts(now)
      .find((p) => p.type === 'timeZoneName')?.value || tz;
  } catch {
    tzInfo = 'UTC';
  }
  return [
    'Current date and time:',
    `- ISO (UTC): ${now.toISOString()}`,
    `- Local: ${now.toString()}`,
    `- Timezone: ${tzInfo}`,
    `- Unix timestamp: ${Math.floor(now.getTime() / 1000)}`,
  ].join('\n');
}

function toolMemory(args) {
  const action = String(args.action || 'get').toLowerCase();
  const memory = getMemory(args.key || 'default');
  if (action === 'save') {
    const note = String(args.note || '').trim();
    if (!note) throw new Error('note is required for save');
    memory.push({ at: new Date().toISOString(), note });
    if (memory.length > 200) memory.splice(0, memory.length - 200);
    return `Saved note #${memory.length} to memory.`;
  }
  if (action === 'delete') {
    const n = memory.length;
    memory.length = 0;
    return `Cleared ${n} note(s) from memory.`;
  }
  if (action === 'get') {
    if (!memory.length) return 'Memory is empty.';
    return memory.map((m, i) => `${i + 1}. [${m.at}] ${m.note}`).join('\n');
  }
  throw new Error(`Unknown memory action: ${action}`);
}

// ---------------------------------------------------------------------------
// Retry helper for network-backed tools — one retry with a short delay on
// transient failures (network errors, 429, 5xx).
// ---------------------------------------------------------------------------
async function withRetry(fn, label = 'request') {
  try {
    return await fn();
  } catch (err) {
    const transient = err.name === 'TimeoutError'
      || /HTTP (429|5\d\d)/.test(err.message)
      || /ECONN|network|fetch failed/i.test(err.message || '');
    if (!transient) throw err;
    await new Promise((r) => setTimeout(r, 400));
    try {
      return await fn();
    } catch (err2) {
      throw new Error(`${label} failed after retry: ${err2.message}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Web search — DuckDuckGo Instant Answer API (no key required).
// ---------------------------------------------------------------------------
const DDG_API = 'https://api.duckduckgo.com/';

async function toolWebSearch(args) {
  const query = String(args.query || '').trim();
  if (!query) throw new Error('query is required');

  const url = `${DDG_API}?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
  return withRetry(async () => {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Arsvibe/1.0.0' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Search provider returned HTTP ${res.status}`);

    const data = await res.json();
    const lines = [];
    if (data.AbstractText) {
      lines.push(`Abstract: ${data.AbstractText}`);
      if (data.AbstractURL) lines.push(`Source: ${data.AbstractURL}`);
    }
    const topics = (data.RelatedTopics || []).filter((t) => t && t.Text);
    if (topics.length) {
      lines.push('Top results:');
      for (const t of topics.slice(0, 5)) {
        const first = String(t.Text).split(' - ')[0].slice(0, 200);
        lines.push(`- ${first}`);
      }
    }
    if (!lines.length) {
      return `No instant-answer results for "${query}". Try rephrasing or use fetch_url to browse a specific page.`;
    }
    return lines.join('\n');
  }, 'Web search');
}

// ---------------------------------------------------------------------------
// Page fetch — retrieve a URL and return readable text.
// ---------------------------------------------------------------------------
async function toolFetchUrl(args) {
  const url = String(args.url || '').trim();
  if (!url) throw new Error('url is required');
  if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http:// or https://');

  return withRetry(async () => {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Arsvibe/1.0.0' },
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`Page returned HTTP ${res.status}`);

    const contentType = res.headers.get('content-type') || '';
    const raw = await res.text();

    let text = raw;
    if (contentType.includes('html') || raw.trimStart().startsWith('<')) {
      // Strip scripts/styles/tags and collapse whitespace.
      text = raw
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/\s+/g, ' ')
        .trim();
    }
    const max = 6000;
    if (text.length > max) text = `${text.slice(0, max)}\n… [truncated]`;
    if (!text) return 'The page returned no readable content.';
    return `Content of ${url}:\n${text}`;
  }, 'Page fetch');
}

// ---------------------------------------------------------------------------
// Website building — the agent can build entire static websites.
// ---------------------------------------------------------------------------
function toolBuildWebsite(args) {
  const name = String(args.name || '').trim() || 'Untitled site';
  const description = String(args.description || '').trim();
  const files = args.files;
  if (!files || typeof files !== 'object' || !Object.keys(files).length) {
    throw new Error('files is required — provide the site files as a JSON object of path → content');
  }
  const result = saveSite({ name, description, files });
  if (!result.ok) throw new Error(result.error);
  return [
    `Website "${result.site.name}" built successfully (${result.site.fileCount} file(s)).`,
    `Preview: /sites/${result.site.id}/`,
    'Share the preview URL with the user. The site is a complete static site with index.html.',
  ].join('\n');
}

function toolEditWebsite(args) {
  const id = String(args.id || '').trim();
  if (!id) throw new Error('id is required — the id of the site to edit');
  const files = args.files;
  if (!files || typeof files !== 'object' || !Object.keys(files).length) {
    throw new Error('files is required — provide the files to change as a JSON object of path → content');
  }
  const result = saveSite({
    id,
    name: args.name ? String(args.name) : undefined,
    description: args.description ? String(args.description) : undefined,
    files,
  });
  if (!result.ok) throw new Error(result.error);
  return [
    `Website ${result.site.id} updated (${result.site.fileCount} file(s)).`,
    `Preview: /sites/${result.site.id}/`,
  ].join('\n');
}

function toolListWebsites() {
  const sites = listSites();
  if (!sites.length) return 'No websites have been built yet.';
  return [
    `${sites.length} website(s) built:`,
    ...sites.map((s) => `- ${s.name} (${s.id}) — ${s.fileCount} file(s). Preview: /sites/${s.id}/`),
  ].join('\n');
}

const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'calculator',
      description:
        'Evaluate a mathematical expression exactly. Use for any arithmetic, algebra, trigonometry or numeric computation instead of computing by hand.',
      parameters: {
        type: 'object',
        properties: {
          expression: { type: 'string', description: 'Math expression, e.g. "(3 + 4) * 2", "sqrt(2)", "2*pi*60"' },
        },
        required: ['expression'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_current_datetime',
      description: 'Get the current date, time, timezone and Unix timestamp. Use whenever current date/time is relevant.',
      parameters: {
        type: 'object',
        properties: {
          timezone: { type: 'string', description: 'Optional IANA timezone, e.g. "Asia/Kolkata"' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_search',
      description:
        'Search the web for current information, facts, news or definitions. Returns an abstract and top results. Use for anything that requires up-to-date or real-world knowledge.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The search query' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fetch_url',
      description:
        'Fetch a web page or document and return its readable text content. Use to read a specific URL the user mentioned or to dig deeper into a topic.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Full http(s) URL to fetch' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'build_website',
      description:
        'Build an entire static website from a description. Provide the complete site as a JSON object of file paths to file contents (HTML, CSS, JS, images as data or SVG). Always include an index.html. The site is saved and served at /sites/<id>/ — tell the user the preview URL.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Site name, e.g. "Portfolio of Alex"' },
          description: { type: 'string', description: 'What the site is about' },
          files: {
            type: 'object',
            description: 'Map of relative file paths to file contents',
            additionalProperties: true,
          },
        },
        required: ['name', 'files'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_website',
      description:
        'Update an existing website built earlier. Provide the site id and the files to change (full new content for each file). Get ids from list_websites.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Site id returned by build_website or list_websites' },
          name: { type: 'string', description: 'Optional new site name' },
          files: {
            type: 'object',
            description: 'Map of relative file paths to new file contents',
            additionalProperties: true,
          },
        },
        required: ['id', 'files'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_websites',
      description: 'List all websites built so far, with their ids and preview URLs.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory',
      description:
        'A persistent scratchpad for this conversation. Save important facts, decisions or notes so they survive across the conversation, or retrieve/clear them.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['save', 'get', 'delete'], description: 'Action to perform' },
          note: { type: 'string', description: 'Note text (for save)' },
          key: { type: 'string', description: 'Memory slot key (default "default")' },
        },
        required: ['action'],
      },
    },
  },
];

const TOOL_IMPLEMENTATIONS = {
  calculator: toolCalculator,
  get_current_datetime: toolGetDateTime,
  web_search: toolWebSearch,
  fetch_url: toolFetchUrl,
  build_website: toolBuildWebsite,
  edit_website: toolEditWebsite,
  list_websites: toolListWebsites,
  memory: toolMemory,
};

async function executeTool(name, argsJson) {
  const fn = TOOL_IMPLEMENTATIONS[name];
  if (!fn) return `Unknown tool: ${name}`;
  let args;
  try {
    args = argsJson ? JSON.parse(argsJson) : {};
  } catch {
    args = {};
  }
  try {
    return String(await fn(args));
  } catch (err) {
    return `Tool error: ${err.message}`;
  }
}

module.exports = { TOOL_DEFINITIONS, executeTool, memoryStore, evalExpr };
