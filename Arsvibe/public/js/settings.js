/**
 * Arsvibe — settings modal: connection, model, generation params, agent tools.
 */
(function (global) {
  'use strict';

  const els = {};

  function init() {
    els.overlay = document.getElementById('settings-overlay');
    els.close = document.getElementById('settings-close');
    els.baseUrl = document.getElementById('set-base-url');
    els.apiKey = document.getElementById('set-api-key');
    els.toggleKey = document.getElementById('btn-toggle-key');
    els.test = document.getElementById('btn-test');
    els.testResult = document.getElementById('test-result');
    els.model = document.getElementById('set-model');
    els.modelOptions = document.getElementById('model-options');
    els.modelInfo = document.getElementById('model-list-info');
    els.fetchModels = document.getElementById('btn-fetch-models');
    els.temperature = document.getElementById('set-temperature');
    els.tempValue = document.getElementById('temp-value');
    els.maxTokens = document.getElementById('set-max-tokens');
    els.tools = document.getElementById('set-tools');
    els.toolsState = document.getElementById('tools-state');
    els.system = document.getElementById('set-system');
    els.clearData = document.getElementById('btn-clear-data');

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
    els.model.addEventListener('change', () => {
      Store.update({ model: els.model.value.trim() || 'Arsvibe' });
    });
    els.temperature.addEventListener('input', () => {
      els.tempValue.textContent = parseFloat(els.temperature.value).toFixed(1);
      Store.update({ temperature: parseFloat(els.temperature.value) });
    });
    els.maxTokens.addEventListener('change', () => {
      Store.update({ maxTokens: Math.max(1, parseInt(els.maxTokens.value, 10) || 2048) });
    });
    els.tools.addEventListener('change', () => {
      const on = els.tools.checked;
      els.toolsState.textContent = on ? 'on' : 'off';
      Store.update({ toolsEnabled: on });
    });
    els.system.addEventListener('change', () => {
      Store.update({ systemPrompt: els.system.value });
    });

    els.toggleKey.addEventListener('click', () => {
      const isPw = els.apiKey.type === 'password';
      els.apiKey.type = isPw ? 'text' : 'password';
      els.toggleKey.textContent = isPw ? '🙈' : '👁';
    });

    els.test.addEventListener('click', onTest);
    els.fetchModels.addEventListener('click', onFetchModels);

    els.clearData.addEventListener('click', () => {
      if (confirm('Clear all conversations, settings and the stored API key? This cannot be undone.')) {
        Store.clearAllData();
        syncFromState();
        Chat.renderAll();
        Toast.show('All local data cleared', 'success');
        updateConnectionStatus('idle');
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

  function syncFromState() {
    const s = Store.getState();
    if (document.activeElement !== els.baseUrl) els.baseUrl.value = s.baseUrl;
    if (document.activeElement !== els.apiKey) els.apiKey.value = s.apiKey;
    if (document.activeElement !== els.model) els.model.value = s.model;
    if (document.activeElement !== els.temperature) els.temperature.value = s.temperature;
    els.tempValue.textContent = parseFloat(s.temperature).toFixed(1);
    if (document.activeElement !== els.maxTokens) els.maxTokens.value = s.maxTokens;
    els.tools.checked = s.toolsEnabled;
    els.toolsState.textContent = s.toolsEnabled ? 'on' : 'off';
    if (document.activeElement !== els.system) els.system.value = s.systemPrompt;

    // model datalist
    els.modelOptions.innerHTML = '';
    for (const m of s.knownModels) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.label = m.name;
      els.modelOptions.appendChild(opt);
    }
    if (s.knownModels.length) {
      els.modelInfo.innerHTML = `${s.knownModels.length} model(s) loaded from the API.`;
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
    }
  }

  async function onFetchModels() {
    const s = Store.getState();
    if (!s.apiKey.trim()) {
      setTestResult('Enter your API key first', 'err');
      return;
    }
    els.fetchModels.disabled = true;
    try {
      const result = await API.fetchModels(s.baseUrl, s.apiKey);
      if (result.ok && result.models.length) {
        Store.update({ knownModels: result.models });
        syncFromState();
        els.modelInfo.textContent = `${result.models.length} model(s) loaded.`;
        Toast.show(`Loaded ${result.models.length} model(s)`, 'success');
        setTestResult(`✓ ${result.models.length} model(s) loaded in ${result.latencyMs} ms`, 'ok');
        updateConnectionStatus('ok');
      } else {
        setTestResult(`✗ ${result.error || 'No models found'}`, 'err');
        updateConnectionStatus('err');
      }
    } catch (err) {
      setTestResult(`✗ ${err.message}`, 'err');
    } finally {
      els.fetchModels.disabled = false;
    }
  }

  /** Update the sidebar connection badge. */
  function updateConnectionStatus(kind) {
    const s = Store.getState();
    const badge = document.getElementById('conn-status');
    const dot = document.getElementById('conn-dot');
    const text = document.getElementById('conn-text');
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

  global.Settings = { init, open, close, updateConnectionStatus };
})(window);
