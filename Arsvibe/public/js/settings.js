/**
 * Arsvibe — settings modal: connection, model filter, generation params,
 * agent tools, memory, and data management.
 */
(function (global) {
  'use strict';

  const els = {};

  function init() {
    els.overlay = document.getElementById('settings-modal');
    els.close = document.getElementById('settings-close');
    els.baseUrl = document.getElementById('settings-baseurl');
    els.apiKey = document.getElementById('settings-apikey');
    els.toggleKey = document.getElementById('btn-toggle-key');
    els.test = document.getElementById('btn-test-conn');
    els.fetchModels = document.getElementById('btn-fetch-models');
    els.testResult = document.getElementById('test-result');
    els.modelsFilter = document.getElementById('settings-models');
    els.temperature = document.getElementById('settings-temperature');
    els.tempValue = document.getElementById('settings-temperature-val');
    els.maxTokens = document.getElementById('settings-maxtokens');
    els.agentMode = document.getElementById('settings-agent-mode');
    els.memory = document.getElementById('settings-memory');
    els.clearConvs = document.getElementById('btn-clear-conversations');

    syncFromState();

    document.getElementById('btn-settings').addEventListener('click', open);
    els.close.addEventListener('click', close);
    els.overlay.addEventListener('click', (e) => { if (e.target === els.overlay) close(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !els.overlay.hidden) close();
    });

    els.baseUrl.addEventListener('change', () => {
      Store.update({ baseUrl: els.baseUrl.value.trim() || Store.DEFAULT_BASE_URL });
    });
    els.apiKey.addEventListener('change', () => {
      Store.update({ apiKey: els.apiKey.value.trim() });
      updateConnectionStatus('idle');
    });
    els.modelsFilter.addEventListener('change', () => {
      Store.update({ enabledModels: els.modelsFilter.value });
    });
    els.temperature.addEventListener('input', () => {
      els.tempValue.textContent = parseFloat(els.temperature.value).toFixed(1);
      Store.update({ temperature: parseFloat(els.temperature.value) });
    });
    els.maxTokens.addEventListener('change', () => {
      Store.update({ maxTokens: Math.max(1, parseInt(els.maxTokens.value, 10) || 2048) });
    });
    els.agentMode.addEventListener('change', () => {
      Store.update({ toolsEnabled: els.agentMode.checked });
      syncHeaderToggles();
    });
    els.memory.addEventListener('change', () => {
      Store.update({ memoryEnabled: els.memory.checked });
      syncHeaderToggles();
    });

    els.toggleKey.addEventListener('click', () => {
      const isPw = els.apiKey.type === 'password';
      els.apiKey.type = isPw ? 'text' : 'password';
      els.toggleKey.textContent = isPw ? 'Hide' : 'Show';
    });

    els.test.addEventListener('click', onTest);
    els.fetchModels.addEventListener('click', onFetchModels);

    els.clearConvs.addEventListener('click', () => {
      if (confirm('Clear all conversations and stored video results? Settings are kept. This cannot be undone.')) {
        const s = Store.getState();
        Store.update({ conversations: [], activeConvId: null, videoResults: [] });
        Chat.renderAll();
        if (global.VideoUI && VideoUI.renderResults) VideoUI.renderResults();
        Toast.show('Conversations cleared', 'success');
        updateConnectionStatus(s.apiKey ? 'idle' : 'idle');
      }
    });

    Store.subscribe(syncFromState);
  }

  function open() {
    syncFromState();
    els.overlay.hidden = false;
    setTimeout(() => els.baseUrl.focus(), 50);
  }

  function close() {
    els.overlay.hidden = true;
  }

  /** Keep the header pills in sync with the store when settings change. */
  function syncHeaderToggles() {
    const s = Store.getState();
    const agentBtn = document.getElementById('btn-agent-mode');
    const memBtn = document.getElementById('btn-mem');
    if (agentBtn) agentBtn.classList.toggle('on', s.toolsEnabled);
    if (memBtn) memBtn.classList.toggle('on', s.memoryEnabled);
  }

  function syncFromState() {
    const s = Store.getState();
    if (document.activeElement !== els.baseUrl) els.baseUrl.value = s.baseUrl;
    if (document.activeElement !== els.apiKey) els.apiKey.value = s.apiKey;
    if (document.activeElement !== els.modelsFilter) els.modelsFilter.value = s.enabledModels;
    if (document.activeElement !== els.temperature) els.temperature.value = s.temperature;
    els.tempValue.textContent = parseFloat(s.temperature).toFixed(1);
    if (document.activeElement !== els.maxTokens) els.maxTokens.value = s.maxTokens;
    els.agentMode.checked = s.toolsEnabled;
    els.memory.checked = s.memoryEnabled;
    syncHeaderToggles();

    // Model availability summary.
    const available = s.knownModels.length;
    if (s.knownModels.length) {
      const filtered = Store.filteredModels();
      els.testResult.title = `${filtered.length} of ${available} model(s) enabled.`;
    } else {
      els.testResult.title = '';
    }
  }

  function setTestResult(text, kind) {
    els.testResult.textContent = text;
    els.testResult.className = `test-result ${kind}`;
  }

  async function onTest() {
    const s = Store.getState();
    if (!s.apiKey.trim()) {
      setTestResult('Enter your API key first', 'err');
      els.apiKey.focus();
      return;
    }
    els.test.disabled = true;
    els.fetchModels.disabled = true;
    setTestResult('Testing connection...', 'testing');
    updateConnectionStatus('testing');
    try {
      const result = await API.testConnection(s.baseUrl, s.apiKey);
      if (result.ok) {
        const chatNote = result.chat
          ? (result.chat.ok
              ? ` · chat ✓`
              : ` · chat ✗ (${String(result.chat.error || 'no response').slice(0, 120)})`)
          : '';
        setTestResult(
          `✓ Connected — ${result.modelCount} model(s) in ${result.latencyMs} ms${chatNote}`,
          'ok'
        );
        if (result.models && result.models.length) {
          Store.update({ knownModels: result.models });
          syncFromState();
          if (global.VideoUI && VideoUI.updateModelOptions) {
            VideoUI.updateModelOptions(Store.filteredModels());
          }
        }
        updateConnectionStatus('ok');
      } else {
        const chatNote = result.chat && !result.chat.ok
          ? ` · chat error: ${String(result.chat.error || 'no response').slice(0, 120)}`
          : '';
        setTestResult(`✗ ${result.error || 'Connection failed'}${chatNote}`, 'err');
        updateConnectionStatus('err');
      }
    } catch (err) {
      setTestResult(`✗ ${err.message}`, 'err');
      updateConnectionStatus('err');
    } finally {
      els.test.disabled = false;
      els.fetchModels.disabled = false;
    }
  }

  async function onFetchModels() {
    const s = Store.getState();
    if (!s.apiKey.trim()) {
      setTestResult('Enter your API key first', 'err');
      return;
    }
    els.test.disabled = true;
    els.fetchModels.disabled = true;
    try {
      const result = await API.fetchModels(s.baseUrl, s.apiKey);
      if (result.ok && result.models.length) {
        Store.update({ knownModels: result.models });
        syncFromState();
        if (global.VideoUI && VideoUI.updateModelOptions) {
          VideoUI.updateModelOptions(Store.filteredModels());
        }
        setTestResult(`✓ ${result.models.length} model(s) loaded in ${result.latencyMs} ms`, 'ok');
        updateConnectionStatus('ok');
        Toast.show(`Loaded ${result.models.length} model(s)`, 'success');
      } else {
        setTestResult(`✗ ${result.error || 'No models found'}`, 'err');
        updateConnectionStatus('err');
      }
    } catch (err) {
      setTestResult(`✗ ${err.message}`, 'err');
    } finally {
      els.test.disabled = false;
      els.fetchModels.disabled = false;
    }
  }

  /** Update the sidebar connection badge. */
  function updateConnectionStatus(kind) {
    const s = Store.getState();
    const badge = document.getElementById('conn-status');
    const text = document.getElementById('conn-text');
    if (badge) {
      badge.classList.remove('ok', 'err', 'testing');
      if (kind === 'ok') {
        badge.classList.add('ok');
        text.textContent = `Connected · ${s.model}`;
      } else if (kind === 'err') {
        badge.classList.add('err');
        text.textContent = 'Connection failed';
      } else if (kind === 'testing') {
        badge.classList.add('testing');
        text.textContent = 'Testing...';
      } else {
        text.textContent = s.apiKey ? 'Configured' : 'Not configured';
      }
    }
  }

  global.Settings = { init, open, close, updateConnectionStatus, syncHeaderToggles };
})(window);
