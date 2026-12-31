/**
 * Frontend smoke test: loads index.html in jsdom, executes all frontend
 * scripts, and verifies core flows (boot, store, chat rendering, markdown,
 * settings, agent thinking UI) work without errors.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.join(__dirname, '..');
// Strip external script/link tags — we inject the scripts manually below so
// they execute exactly once (resources:'usable' would otherwise fetch them
// from a live server and double-execute everything), and stylesheet links
// would fail without a running server.
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8')
  .replace(/<script[^>]*src=[^>]*><\/script>/g, '')
  .replace(/<link[^>]*>/g, '');

let failures = 0;
function check(name, ok, detail) {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

const errors = [];
const virtualConsole = new VirtualConsole();
virtualConsole.on('jsdomError', (e) => errors.push(e));
virtualConsole.on('error', (...args) => errors.push(args.join(' ')));

const dom = new JSDOM(html, {
  runScripts: 'dangerously',
  resources: 'usable',
  url: 'http://localhost:3000/',
  pretendToBeVisual: true,
  virtualConsole,
});

const { window } = dom;

// Load and execute the frontend scripts in order (jsdom can't fetch local files
// reliably with resources:'usable' for relative script tags without a server).
const scripts = [
  'public/vendor/marked.min.js',
  'public/vendor/prism.js',
  'public/vendor/prism-c.js',
  'public/vendor/prism-python.js',
  'public/vendor/prism-json.js',
  'public/vendor/prism-bash.js',
  'public/vendor/prism-sql.js',
  'public/vendor/prism-markdown.js',
  'public/vendor/prism-typescript.js',
  'public/vendor/prism-go.js',
  'public/vendor/prism-rust.js',
  'public/vendor/prism-java.js',
  'public/vendor/prism-cpp.js',
  'public/vendor/prism-yaml.js',
  'public/vendor/prism-diff.js',
  'public/vendor/prism-csharp.js',
  'public/vendor/prism-php.js',
  'public/js/store.js',
  'public/js/api.js',
  'public/js/markdown.js',
  'public/js/settings.js',
  'public/js/chat.js',
  'public/js/build.js',
  'public/js/app.js',
];

for (const rel of scripts) {
  const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const script = window.document.createElement('script');
  script.textContent = code;
  window.document.body.appendChild(script);
}

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function main() {
  await wait(300); // let boot() run

  check('no JS errors during boot', errors.length === 0, errors.map(String).slice(0, 2).join(' | '));
  check('window.Store exists', typeof window.Store === 'object');
  check('window.API exists', typeof window.API === 'object');
  check('window.Chat exists', typeof window.Chat === 'object');
  check('window.Settings exists', typeof window.Settings === 'object');
  check('window.Toast exists', typeof window.Toast === 'object');
  check('window.Markdown exists', typeof window.Markdown === 'object');
  check('window.BuildUI exists', typeof window.BuildUI === 'object');
  check('Build view present', window.document.getElementById('view-build') !== null);
  check('Build view hidden initially', window.document.getElementById('view-build').hidden === true);
  check('Chat/Build nav tabs present', window.document.getElementById('nav-chat') !== null && window.document.getElementById('nav-build') !== null);
  check('Aurora backdrop present', window.document.querySelector('.aurora-bg') !== null);
  check('Activity rail present', window.document.getElementById('activity-rail') !== null);
  check('Icon dock present', window.document.getElementById('sidebar') !== null);
  check('Conversation drawer present', window.document.getElementById('conv-drawer') !== null);

  const s = window.Store.getState();
  check('default base URL is bansos.gratis/v1', s.baseUrl === 'https://bansos.gratis/v1', s.baseUrl);
  check('default model is a real provider model', s.model === 'deepseek-v4.1-flash', s.model);
  check('presets defined', window.Store.PRESETS.length === 6);
  check('memory enabled by default', s.memoryEnabled === true);
  check('identity: system prompt credits Editz900s',
    s.systemPrompt.includes('Editz900s') && s.systemPrompt.includes('built you'), '');
  check('agent prompt defined', typeof window.Store.AGENT_SYSTEM_PROMPT === 'string' && window.Store.AGENT_SYSTEM_PROMPT.length > 20);
  check('filteredModels helper exists', typeof window.Store.filteredModels === 'function');

  // new conversation + message rendering
  const conv = window.Store.newConversation();
  check('new conversation created', !!conv.id);
  window.Store.addMessage(conv.id, { role: 'user', content: 'Hello world' });
  window.Store.addMessage(conv.id, { role: 'assistant', content: '**Hi** there\n\n```python\nprint(1)\n```', usage: { total_tokens: 12 } });
  window.Chat.renderAll();
  await wait(100);

  const msgs = window.document.querySelectorAll('.msg-row');
  check('two message rows rendered', msgs.length === 2, `${msgs.length} rows`);
  const assistantBubble = window.document.querySelector('.msg-row.assistant .msg-bubble');
  check('assistant markdown rendered (bold)', assistantBubble && assistantBubble.innerHTML.includes('<strong>Hi</strong>'));
  check('code block rendered', assistantBubble && assistantBubble.querySelector('.code-block pre code') !== null);
  check('code language label rendered', assistantBubble && assistantBubble.querySelector('.code-lang').textContent === 'python');
  check('copy-code button rendered', assistantBubble && assistantBubble.querySelector('.copy-code') !== null);

  // history compaction: a long conversation is summarized and recent
  // messages are kept
  const longConv = window.Store.newConversation();
  for (let i = 0; i < 30; i++) {
    window.Store.addMessage(longConv.id, { role: 'user', content: `Question number ${i} about topic ${i}` });
    window.Store.addMessage(longConv.id, { role: 'assistant', content: `Answer number ${i} with details.` });
  }
  window.Store.update({ activeConvId: longConv.id });
  const built = window.Chat.buildMessages();
  check('long conversation is compacted',
    built.out.length === 20 && built.system.includes('Summary of earlier conversation'),
    `${built.out.length} messages kept`);
  check('compact summary quotes earlier turns', built.system.includes('Question number 0'), '');

  // edit button on user messages
  window.Store.update({ activeConvId: conv.id });
  window.Chat.renderAll();
  await wait(50);
  const editBtn = window.document.querySelector('.msg-row.user .msg-meta button');
  check('edit button rendered on user message', editBtn !== null && /Edit/.test(editBtn.textContent), editBtn ? editBtn.textContent.trim() : 'none');

  // settings modal
  window.Settings.open();
  check('settings modal opens', !window.document.getElementById('settings-modal').hidden);
  window.document.getElementById('settings-apikey').value = 'sk-test-123';
  window.document.getElementById('settings-apikey').dispatchEvent(new window.Event('change'));
  check('API key saved to store', window.Store.getState().apiKey === 'sk-test-123');
  window.Settings.close();
  check('settings modal closes', window.document.getElementById('settings-modal').hidden);

  // enabled-models filter
  window.document.getElementById('settings-models').value = 'claude-opus-5.5, gpt-6.3-astra';
  window.document.getElementById('settings-models').dispatchEvent(new window.Event('change'));
  check('enabled models saved', window.Store.getState().enabledModels === 'claude-opus-5.5, gpt-6.3-astra');
  window.Store.update({ knownModels: [{ id: 'claude-opus-5.5', name: 'Opus 5.5' }, { id: 'gpt-6.3-astra', name: 'GPT 6.3' }, { id: 'other-model', name: 'Other' }] });
  const filtered = window.Store.filteredModels();
  check('filteredModels respects enabled list', filtered.length === 2 && filtered.every((m) => ['claude-opus-5.5', 'gpt-6.3-astra'].includes(m.id)));

  // theme toggle
  window.document.getElementById('btn-theme').click();
  check('theme toggled to light', window.document.documentElement.getAttribute('data-theme') === 'light');
  window.document.getElementById('btn-theme').click();
  check('theme toggled back to dark', window.document.documentElement.getAttribute('data-theme') === 'dark');

  // sidebar toggle
  const sidebar = window.document.getElementById('sidebar');
  window.document.getElementById('btn-collapse').click();
  check('sidebar collapses', sidebar.classList.contains('collapsed'));
  window.document.getElementById('btn-collapse').click();
  check('sidebar expands', !sidebar.classList.contains('collapsed'));

  // model menu
  window.document.getElementById('model-badge').click();
  check('model menu opens', window.document.getElementById('model-menu').classList.contains('open'));

  // scroll-to-bottom button
  const scrollBtn = window.document.getElementById('btn-scroll-bottom');
  check('scroll-to-bottom button exists', scrollBtn !== null);
  check('scroll-to-bottom hidden when near bottom', scrollBtn.hidden === true);

  // Build view switching
  window.App.switchView('build');
  check('build view shown on switch', !window.document.getElementById('view-build').hidden);
  check('chat view hidden when build active', window.document.getElementById('view-chat').hidden);
  check('build nav tab active', window.document.getElementById('nav-build').classList.contains('active'));
  await wait(150);
  check('gallery renders (empty state)', window.document.querySelector('.sites-empty') !== null || window.document.querySelector('.site-card') !== null);
  check('build prompt bar present', window.document.getElementById('build-prompt') !== null);
  check('device toggle present', window.document.getElementById('device-desktop') !== null && window.document.getElementById('device-mobile') !== null);
  window.App.switchView('chat');
  check('chat view restored', !window.document.getElementById('view-chat').hidden);

  // thinking block rendering (agent reasoning)
  const conv2 = window.Store.newConversation();
  window.Store.addMessage(conv2.id, { role: 'user', content: 'Think please' });
  window.Store.addMessage(conv2.id, { role: 'assistant', content: '**Done**', reasoning: 'Step 1: plan. Step 2: act.' });
  window.Chat.renderAll();
  await wait(100);
  const thinking = window.document.querySelector('.thinking-block');
  check('thinking block rendered for reasoning', thinking !== null && thinking.querySelector('.thinking-body').textContent.includes('Step 1'));
  check('thinking block is collapsible', thinking.tagName === 'DETAILS' && thinking.querySelector('summary') !== null);

  // agent mode toggle writes toolsEnabled
  window.document.getElementById('settings-agent-mode').checked = true;
  window.document.getElementById('settings-agent-mode').dispatchEvent(new window.Event('change'));
  check('agent mode saved to store', window.Store.getState().toolsEnabled === true);
  window.document.getElementById('settings-agent-mode').checked = false;
  window.document.getElementById('settings-agent-mode').dispatchEvent(new window.Event('change'));

  // no video UI remains
  check('video view removed', window.document.getElementById('view-video') === null);
  check('video script removed', !window.document.querySelector('script[src*="video.js"]'));

  // markdown edge cases
  const edge = window.Markdown.renderMarkdown('<script>alert(1)</script>\n\n**bold** <a href="javascript:alert(1)">x</a>');
  check('XSS script stripped', !edge.includes('<script>'));
  check('javascript: href stripped', !edge.includes('javascript:'));
  check('markdown still works', edge.includes('<strong>bold</strong>'));

  dom.window.close();
  console.log(failures === 0 ? '\nAll frontend smoke tests passed ✓' : `\n${failures} test(s) FAILED ✗`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Smoke test crashed:', err);
  process.exit(1);
});
