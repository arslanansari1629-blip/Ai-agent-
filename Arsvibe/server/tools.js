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

// ---------------------------------------------------------------------------
// Weather — wttr.in (no API key required).
// ---------------------------------------------------------------------------
async function toolGetWeather(args) {
  const location = String(args.location || args.city || '').trim();
  if (!location) throw new Error('location is required');
  return withRetry(async () => {
    const res = await fetch(`https://wttr.in/${encodeURIComponent(location)}?format=j1`, {
      headers: { 'User-Agent': 'Arsvibe/1.0.0' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Weather service returned HTTP ${res.status}`);
    const data = await res.json();
    const cur = data.current_condition && data.current_condition[0];
    if (!cur) return `No weather data available for "${location}".`;
    const desc = cur.weatherDesc && cur.weatherDesc[0] ? cur.weatherDesc[0].value : 'Unknown';
    const lines = [
      `Weather in ${location}:`,
      `- Conditions: ${desc}`,
      `- Temperature: ${cur.temp_C}°C / ${cur.temp_F}°F`,
      `- Feels like: ${cur.FeelsLikeC}°C / ${cur.FeelsLikeF}°F`,
      `- Humidity: ${cur.humidity}%`,
      `- Wind: ${cur.windspeedKmph} km/h (${cur.winddir16Point})`,
      `- Visibility: ${cur.visibility} km`,
      `- Pressure: ${cur.pressure} hPa`,
    ];
    if (data.nearest_area && data.nearest_area[0]) {
      lines.push(`- Area: ${data.nearest_area[0].areaName[0].value}, ${data.nearest_area[0].region[0].value}`);
    }
    return lines.join('\n');
  }, 'Weather');
}

// ---------------------------------------------------------------------------
// Unit conversion — pure math, no network.
// ---------------------------------------------------------------------------
const UNIT_TABLES = {
  length: {
    base: 'm',
    units: {
      mm: 0.001, cm: 0.01, m: 1, km: 1000,
      in: 0.0254, ft: 0.3048, yd: 0.9144, mi: 1609.344,
    },
  },
  mass: {
    base: 'g',
    units: {
      mg: 0.001, g: 1, kg: 1000, t: 1e6,
      oz: 28.3495, lb: 453.592,
    },
  },
  volume: {
    base: 'l',
    units: {
      ml: 0.001, l: 1, gal: 3.78541, pt: 0.473176, cup: 0.236588,
      'fl oz': 0.0295735,
    },
  },
  temperature: { base: 'c', special: true },
};

function toolConvertUnits(args) {
  const value = Number(args.value);
  const from = String(args.from || '').trim().toLowerCase();
  const to = String(args.to || '').trim().toLowerCase();
  if (!isFinite(value)) throw new Error('value must be a number');
  if (!from || !to) throw new Error('from and to are required');

  // Temperature has special conversion logic.
  if (['c', 'f', 'k'].includes(from) && ['c', 'f', 'k'].includes(to)) {
    let c;
    if (from === 'c') c = value;
    else if (from === 'f') c = (value - 32) * (5 / 9);
    else c = value - 273.15;
    let out;
    if (to === 'c') out = c;
    else if (to === 'f') out = c * (9 / 5) + 32;
    else out = c + 273.15;
    return `${value} ${from.toUpperCase()} = ${out.toFixed(4)} ${to.toUpperCase()}`;
  }

  // Find which category both units belong to.
  let category = null;
  for (const [cat, table] of Object.entries(UNIT_TABLES)) {
    if (cat === 'temperature') continue;
    if (table.units[from] !== undefined && table.units[to] !== undefined) {
      category = cat;
      break;
    }
  }
  if (!category) {
    throw new Error(`Cannot convert "${from}" to "${to}" — unsupported or mismatched units`);
  }
  const table = UNIT_TABLES[category];
  const result = (value * table.units[from]) / table.units[to];
  return `${value} ${from} = ${result.toFixed(6)} ${to} (${category})`;
}

// ---------------------------------------------------------------------------
// Text analysis — word/char/sentence stats + reading time.
// ---------------------------------------------------------------------------
function toolTextStats(args) {
  const text = String(args.text || '');
  if (!text.trim()) throw new Error('text is required');
  const words = text.trim().split(/\s+/);
  const sentences = text.split(/[.!?]+/).filter((s) => s.trim());
  const paragraphs = text.split(/\n+/).filter((p) => p.trim());
  const chars = text.length;
  const charsNoSpaces = text.replace(/\s/g, '').length;
  const readingTimeMin = words.length / 200; // average 200 wpm
  const lines = [
    `Text statistics:`,
    `- Characters: ${chars} (${charsNoSpaces} without spaces)`,
    `- Words: ${words.length}`,
    `- Sentences: ${sentences.length}`,
    `- Paragraphs: ${paragraphs.length}`,
    `- Reading time: ~${readingTimeMin.toFixed(1)} min (at 200 wpm)`,
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Sentiment analysis — lightweight lexicon-based scoring.
// ---------------------------------------------------------------------------
const POSITIVE_WORDS = new Set([
  'good', 'great', 'excellent', 'amazing', 'wonderful', 'fantastic', 'love',
  'like', 'happy', 'joy', 'positive', 'best', 'awesome', 'beautiful',
  'perfect', 'brilliant', 'outstanding', 'delight', 'pleased', 'success',
]);
const NEGATIVE_WORDS = new Set([
  'bad', 'terrible', 'awful', 'hate', 'dislike', 'sad', 'angry', 'worst',
  'poor', 'negative', 'fail', 'failure', 'problem', 'issue', 'broken',
  'disappointing', 'horrible', 'ugly', 'wrong', 'pain',
]);

function toolSentiment(args) {
  const text = String(args.text || '');
  if (!text.trim()) throw new Error('text is required');
  const words = text.toLowerCase().match(/[a-z']+/g) || [];
  let pos = 0;
  let neg = 0;
  for (const w of words) {
    if (POSITIVE_WORDS.has(w)) pos += 1;
    if (NEGATIVE_WORDS.has(w)) neg += 1;
  }
  const total = pos + neg;
  let label;
  let score;
  if (total === 0) {
    label = 'neutral';
    score = 0;
  } else {
    score = (pos - neg) / total; // -1 to 1
    label = score > 0.2 ? 'positive' : score < -0.2 ? 'negative' : 'neutral';
  }
  return [
    `Sentiment analysis:`,
    `- Label: ${label}`,
    `- Score: ${score.toFixed(3)} (-1 = very negative, +1 = very positive)`,
    `- Positive words: ${pos}`,
    `- Negative words: ${neg}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Date calculator — add/subtract, diff, day-of-week.
// ---------------------------------------------------------------------------
function toolDateCalculator(args) {
  const action = String(args.action || '').trim().toLowerCase();
  if (!action) throw new Error('action is required (add, subtract, diff, dayofweek)');

  if (action === 'add' || action === 'subtract') {
    const dateStr = String(args.date || '').trim();
    const days = Number(args.days);
    if (!dateStr || !isFinite(days)) throw new Error('date and days are required');
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) throw new Error(`Invalid date: "${dateStr}"`);
    d.setDate(d.getDate() + (action === 'add' ? days : -days));
    return `${action === 'add' ? 'Adding' : 'Subtracting'} ${days} day(s) from ${dateStr}:\n${d.toISOString().slice(0, 10)} (${d.toLocaleDateString('en-US', { weekday: 'long' })})`;
  }

  if (action === 'diff') {
    const d1 = new Date(String(args.date1 || '').trim());
    const d2 = new Date(String(args.date2 || '').trim());
    if (isNaN(d1.getTime()) || isNaN(d2.getTime())) throw new Error('date1 and date2 are required and must be valid');
    const ms = Math.abs(d2.getTime() - d1.getTime());
    const days = Math.round(ms / 86400000);
    return `Difference between dates:\n- ${d1.toISOString().slice(0, 10)} and ${d2.toISOString().slice(0, 10)}\n- ${days} day(s)`;
  }

  if (action === 'dayofweek') {
    const d = new Date(String(args.date || '').trim());
    if (isNaN(d.getTime())) throw new Error(`Invalid date: "${args.date}"`);
    return `${d.toISOString().slice(0, 10)} is a ${d.toLocaleDateString('en-US', { weekday: 'long' })}`;
  }

  throw new Error(`Unknown action "${action}". Use add, subtract, diff, or dayofweek.`);
}

// ---------------------------------------------------------------------------
// JSON formatter / validator.
// ---------------------------------------------------------------------------
function toolJsonFormat(args) {
  const input = String(args.text || args.json || '');
  if (!input.trim()) throw new Error('text is required');
  const mode = String(args.mode || 'pretty').trim().toLowerCase();
  try {
    const parsed = JSON.parse(input);
    if (mode === 'minify' || mode === 'compact') {
      return JSON.stringify(parsed);
    }
    return JSON.stringify(parsed, null, 2);
  } catch (err) {
    throw new Error(`Invalid JSON: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Password generator — crypto.getRandomValues (Web Crypto, Worker-safe).
// ---------------------------------------------------------------------------
function toolPasswordGenerator(args) {
  const length = Math.min(128, Math.max(4, Number(args.length) || 16));
  const noUpper = args.no_upper === true || args.noUpper === true;
  const noLower = args.no_lower === true || args.noLower === true;
  const noDigits = args.no_digits === true || args.noDigits === true;
  const noSymbols = args.no_symbols === true || args.noSymbols === true;

  const sets = {
    upper: 'ABCDEFGHJKLMNPQRSTUVWXYZ',
    lower: 'abcdefghijkmnopqrstuvwxyz',
    digits: '23456789',
    symbols: '!@#$%^&*()-_=+[]{}',
  };
  const active = [];
  if (!noUpper) active.push(sets.upper);
  if (!noLower) active.push(sets.lower);
  if (!noDigits) active.push(sets.digits);
  if (!noSymbols) active.push(sets.symbols);
  if (!active.length) throw new Error('At least one character set must be enabled');

  const all = active.join('');
  const arr = new Uint32Array(length);
  crypto.getRandomValues(arr);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += all[arr[i] % all.length];
  }
  return `Generated password (${length} chars):\n${out}`;
}

// ---------------------------------------------------------------------------
// Color converter — hex / rgb / hsl.
// ---------------------------------------------------------------------------
function toolColorConvert(args) {
  const input = String(args.color || '').trim();
  const target = String(args.target || '').trim().toLowerCase();
  if (!input) throw new Error('color is required');
  if (!['hex', 'rgb', 'hsl'].includes(target)) throw new Error('target must be hex, rgb, or hsl');

  // Parse input (hex or rgb).
  let r; let g; let b;
  const hexMatch = input.match(/^#?([0-9a-f]{6})$/i);
  const shortHex = input.match(/^#?([0-9a-f]{3})$/i);
  if (hexMatch) {
    const h = hexMatch[1];
    r = parseInt(h.slice(0, 2), 16);
    g = parseInt(h.slice(2, 4), 16);
    b = parseInt(h.slice(4, 6), 16);
  } else if (shortHex) {
    const h = shortHex[1];
    r = parseInt(h[0] + h[0], 16);
    g = parseInt(h[1] + h[1], 16);
    b = parseInt(h[2] + h[2], 16);
  } else {
    const rgbMatch = input.match(/rgba?\((\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (!rgbMatch) throw new Error(`Cannot parse color: "${input}". Use hex (#rrggbb) or rgb(r,g,b).`);
    r = Number(rgbMatch[1]); g = Number(rgbMatch[2]); b = Number(rgbMatch[3]);
  }

  const toHex = () => `#${[r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
  const toRgb = () => `rgb(${r}, ${g}, ${b})`;
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  const l = (max + min) / 2;
  let h2; let s;
  if (max === min) {
    h2 = 0; s = 0;
  } else {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r / 255) h2 = ((g / 255 - b / 255) / d) % 6;
    else if (max === g / 255) h2 = (b / 255 - r / 255) / d + 2;
    else h2 = (r / 255 - g / 255) / d + 4;
    h2 *= 60;
    if (h2 < 0) h2 += 360;
  }
  const toHsl = () => `hsl(${Math.round(h2)}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%)`;

  if (target === 'hex') return toHex();
  if (target === 'rgb') return toRgb();
  return toHsl();
}

// ---------------------------------------------------------------------------
// Base converter — binary / octal / decimal / hex.
// ---------------------------------------------------------------------------
function toolBaseConvert(args) {
  const value = String(args.value || '').trim();
  const fromBase = Number(args.from_base) || 10;
  const toBase = Number(args.to_base) || 2;
  if (!value) throw new Error('value is required');
  if (![2, 8, 10, 16].includes(fromBase) || ![2, 8, 10, 16].includes(toBase)) {
    throw new Error('from_base and to_base must be 2, 8, 10, or 16');
  }
  const decimal = parseInt(value, fromBase);
  if (isNaN(decimal)) throw new Error(`Invalid number "${value}" for base ${fromBase}`);
  return `${value} (base ${fromBase}) = ${decimal.toString(toBase)} (base ${toBase})`;
}

// ---------------------------------------------------------------------------
// Loan / mortgage calculator.
// ---------------------------------------------------------------------------
function toolLoanCalculator(args) {
  const principal = Number(args.principal);
  const annualRate = Number(args.annual_rate);
  const years = Number(args.years);
  if (!isFinite(principal) || principal <= 0) throw new Error('principal must be a positive number');
  if (!isFinite(annualRate) || annualRate < 0) throw new Error('annual_rate must be a non-negative number');
  if (!isFinite(years) || years <= 0) throw new Error('years must be a positive number');

  const r = annualRate / 100 / 12;
  const n = years * 12;
  let monthly;
  if (r === 0) {
    monthly = principal / n;
  } else {
    monthly = (principal * r * Math.pow(1 + r, n)) / (Math.pow(1 + r, n) - 1);
  }
  const totalPaid = monthly * n;
  const totalInterest = totalPaid - principal;
  return [
    `Loan calculator:`,
    `- Principal: ${principal.toLocaleString()}`,
    `- Annual rate: ${annualRate}%`,
    `- Term: ${years} year(s) (${n} months)`,
    `- Monthly payment: ${monthly.toFixed(2)}`,
    `- Total paid: ${totalPaid.toFixed(2)}`,
    `- Total interest: ${totalInterest.toFixed(2)}`,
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
  {
    type: 'function',
    function: {
      name: 'get_weather',
      description:
        'Get current weather conditions for a location. Returns temperature, conditions, humidity, wind and more. Use for any weather-related question.',
      parameters: {
        type: 'object',
        properties: {
          location: { type: 'string', description: 'City or place name, e.g. "Lucknow" or "New York"' },
        },
        required: ['location'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'convert_units',
      description:
        'Convert a value between units of the same category (length, mass, volume, temperature). Supports mm, cm, m, km, in, ft, yd, mi, mg, g, kg, t, oz, lb, ml, l, gal, pt, cup, fl oz, and C/F/K.',
      parameters: {
        type: 'object',
        properties: {
          value: { type: 'number', description: 'The numeric value to convert' },
          from: { type: 'string', description: 'Source unit, e.g. "km" or "c"' },
          to: { type: 'string', description: 'Target unit, e.g. "mi" or "f"' },
        },
        required: ['value', 'from', 'to'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'text_stats',
      description:
        'Analyze a piece of text and report character count, word count, sentence count, paragraph count and estimated reading time.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The text to analyze' },
        },
        required: ['text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'sentiment_analysis',
      description:
        'Analyze the sentiment of a piece of text and return a label (positive/neutral/negative) with a score and word counts.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The text to analyze' },
        },
        required: ['text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'date_calculator',
      description:
        'Perform date calculations: add or subtract days from a date, find the difference between two dates, or find the day of the week for a date.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add', 'subtract', 'diff', 'dayofweek'], description: 'Which calculation to perform' },
          date: { type: 'string', description: 'A date (YYYY-MM-DD)' },
          days: { type: 'number', description: 'Days to add or subtract (for add/subtract)' },
          date1: { type: 'string', description: 'First date (for diff)' },
          date2: { type: 'string', description: 'Second date (for diff)' },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'json_format',
      description:
        'Validate and format a JSON string. Returns pretty-printed JSON by default, or minified JSON when mode is "minify". Throws an error if the JSON is invalid.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The JSON string to format' },
          mode: { type: 'string', enum: ['pretty', 'minify'], description: 'Output mode (default: pretty)' },
        },
        required: ['text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'password_generator',
      description:
        'Generate a strong random password using cryptographically secure random bytes. Optionally exclude character sets.',
      parameters: {
        type: 'object',
        properties: {
          length: { type: 'number', description: 'Password length (default 16, max 128)' },
          no_upper: { type: 'boolean', description: 'Exclude uppercase letters' },
          no_lower: { type: 'boolean', description: 'Exclude lowercase letters' },
          no_digits: { type: 'boolean', description: 'Exclude digits' },
          no_symbols: { type: 'boolean', description: 'Exclude symbols' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'color_convert',
      description:
        'Convert a color between hex, RGB and HSL formats. Input can be hex (#rrggbb or #rgb) or rgb(r,g,b).',
      parameters: {
        type: 'object',
        properties: {
          color: { type: 'string', description: 'The color value, e.g. "#7c5cff" or "rgb(124,92,255)"' },
          target: { type: 'string', enum: ['hex', 'rgb', 'hsl'], description: 'Target format' },
        },
        required: ['color', 'target'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'base_convert',
      description:
        'Convert a number between binary, octal, decimal and hexadecimal bases.',
      parameters: {
        type: 'object',
        properties: {
          value: { type: 'string', description: 'The number value to convert' },
          from_base: { type: 'number', description: 'Source base (2, 8, 10, or 16)' },
          to_base: { type: 'number', description: 'Target base (2, 8, 10, or 16)' },
        },
        required: ['value', 'from_base', 'to_base'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'loan_calculator',
      description:
        'Calculate monthly payments, total interest and total cost for a loan or mortgage given the principal, annual interest rate and term in years.',
      parameters: {
        type: 'object',
        properties: {
          principal: { type: 'number', description: 'Loan amount' },
          annual_rate: { type: 'number', description: 'Annual interest rate in percent' },
          years: { type: 'number', description: 'Loan term in years' },
        },
        required: ['principal', 'annual_rate', 'years'],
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
  get_weather: toolGetWeather,
  convert_units: toolConvertUnits,
  text_stats: toolTextStats,
  sentiment_analysis: toolSentiment,
  date_calculator: toolDateCalculator,
  json_format: toolJsonFormat,
  password_generator: toolPasswordGenerator,
  color_convert: toolColorConvert,
  base_convert: toolBaseConvert,
  loan_calculator: toolLoanCalculator,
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
