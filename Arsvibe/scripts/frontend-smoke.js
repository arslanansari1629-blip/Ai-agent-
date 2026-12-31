/**
 * Frontend smoke test: loads index.html in jsdom, executes all frontend
 * scripts, and verifies core flows (boot, store, chat rendering, markdown,
 * settings, video UI) work without errors.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.join(__dirname, '..');
// Strip external script tags — we inject the scripts manually below so they
// execute exactly once (resources:'usable' would otherwise fetch them from
// a live server and double-execute everything).
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8')
  .replace(/<script[^>]*src=[^>]*><\/script>/g, '');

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
  'public/js/video.js',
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
  check('window.VideoUI exists', typeof window.VideoUI === 'object');
  check('window.Toast exists', typeof window.Toast === 'object');
  check('window.Markdown exists', typeof window.Markdown === 'object');
  check('API.videoGenerate exposed', typeof window.API.videoGenerate === 'function');

  const s = window.Store.getState();
  check('default base URL is bansos.gratis/v1', s.baseUrl === 'https://bansos.gratis/v1', s.baseUrl);
  check('default model is Arsvibe', s.model === 'Arsvibe', s.model);
  check('presets defined', window.Store.PRESETS.length === 6);
  check('memory enabled by default', s.memoryEnabled === true);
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

  // view switching (chat → video → chat)
  window.App.switchView('video');
  check('video view shown', !window.document.getElementById('view-video').hidden);
  check('chat view hidden when video active', window.document.getElementById('view-chat').hidden);
  check('video nav tab active', window.document.getElementById('nav-video').classList.contains('active'));
  window.App.switchView('chat');
  check('chat view restored', !window.document.getElementById('view-chat').hidden);

  // video UI: model select populated from store
  window.Store.update({ knownModels: [{ id: 'claude-opus-5.5', name: 'Opus 5.5' }, { id: 'gpt-6.3-astra', name: 'GPT 6.3' }] });
  window.VideoUI.refreshModels();
  const videoSel = window.document.getElementById('video-model');
  check('video model select populated', videoSel.options.length === 2 && videoSel.value === 'claude-opus-5.5');

  // video result rendering
  window.VideoUI.addResult({ url: 'https://example.com/clip.mp4', model: 'claude-opus-5.5', prompt: 'A sunset over the ocean', via: 'videos-poll', ts: Date.now() });
  const card = window.document.querySelector('.video-card video');
  check('video result card rendered', card !== null && card.getAttribute('src') === 'https://example.com/clip.mp4');
  check('video results persisted in store', window.Store.getState().videoResults.length === 1);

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
