/**
 * Arsvibe — chat view: conversations, streaming, tool calls, controls.
 */
(function (global) {
  'use strict';

  const els = {};
  let streaming = false;
  let abortController = null;

  function init() {
    els.messages = document.getElementById('messages');
    els.welcome = document.getElementById('welcome');
    els.welcomeNotice = document.getElementById('welcome-notice');
    els.input = document.getElementById('composer-input');
    els.send = document.getElementById('btn-send');
    els.stop = document.getElementById('btn-stop');
    els.streamIndicator = document.getElementById('streaming-indicator');
    els.streamText = document.getElementById('streaming-text');
    els.streamTools = document.getElementById('streaming-tools');
    els.convList = document.getElementById('conv-list');
    els.modelBadge = document.querySelector('.model-badge');
    els.modelMenu = document.getElementById('model-menu');
    els.modelMenuList = document.getElementById('model-menu-list');
    els.modelSearch = document.getElementById('model-search');
    els.presetSelect = document.getElementById('preset-select');
    els.toolsBtn = document.getElementById('btn-agent-mode');
    els.regenerateBtn = document.getElementById('btn-regenerate');

    els.regenerateBtn.addEventListener('click', regenerate);

    // composer
    els.input.addEventListener('input', autoGrow);
    els.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (!streaming) send();
      }
    });
    els.send.addEventListener('click', () => { if (!streaming) send(); });
    els.stop.addEventListener('click', stop);

    // new chat
    document.getElementById('btn-new-chat').addEventListener('click', () => {
      Store.newConversation();
      renderAll();
      els.input.focus();
    });

    // model menu
    els.modelBadge.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleModelMenu();
    });
    document.addEventListener('click', () => els.modelMenu.classList.remove('open'));
    els.modelSearch.addEventListener('input', renderModelMenu);

    // presets
    fillPresets();
    els.presetSelect.addEventListener('change', () => {
      const preset = Store.PRESETS.find((p) => p.id === els.presetSelect.value);
      if (!preset) return;
      const conv = Store.getConversation(Store.getState().activeConvId);
      if (conv) {
        Store.update({ systemPrompt: preset.system });
        Store.addMessage(conv.id, { role: 'system', content: preset.system, system: true });
        renderMessages();
      } else {
        Store.update({ systemPrompt: preset.system });
      }
      Toast.show(`Preset applied: ${preset.name}`, 'success');
    });

    // tools toggle
    els.toolsBtn.addEventListener('click', () => {
      const on = !Store.getState().toolsEnabled;
      Store.update({ toolsEnabled: on });
      els.toolsBtn.classList.toggle('on', on);
    });

    // welcome hints
    document.querySelectorAll('.welcome-hint').forEach((hint) => {
      hint.addEventListener('click', () => {
        els.input.value = hint.dataset.prompt;
        autoGrow();
        send();
      });
    });

    Store.subscribe(renderAll);
  }

  function fillPresets() {
    els.presetSelect.innerHTML = '<option value="">Preset: General</option>';
    for (const p of Store.PRESETS) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name;
      els.presetSelect.appendChild(opt);
    }
  }

  function autoGrow() {
    els.input.style.height = 'auto';
    els.input.style.height = Math.min(els.input.scrollHeight, 180) + 'px';
  }

  // ------------------------------------------------------------------------
  // Rendering
  // ------------------------------------------------------------------------

  function renderAll() {
    renderConvList();
    renderMessages();
    syncHeader();
  }

  function syncHeader() {
    const s = Store.getState();
    const label = els.modelBadge.querySelector('#model-badge-label');
    if (label) label.textContent = s.model;
    if (els.toolsBtn) els.toolsBtn.classList.toggle('on', s.toolsEnabled);
    const memBtn = document.getElementById('btn-mem');
    if (memBtn) memBtn.classList.toggle('on', s.memoryEnabled);
    const preset = Store.PRESETS.find((p) => p.system === (Store.getConversation(s.activeConvId)?.systemPrompt || s.systemPrompt));
    els.presetSelect.value = preset ? preset.id : '';
    const conv = Store.getConversation(s.activeConvId);
    const canRegen = conv && conv.messages.some((m) => m.role === 'assistant');
    els.regenerateBtn.hidden = !canRegen;
  }

  function renderConvList() {
    const s = Store.getState();
    els.convList.innerHTML = '';
    for (const conv of s.conversations) {
      const item = document.createElement('div');
      item.className = 'conv-item' + (conv.id === s.activeConvId ? ' active' : '');
      item.innerHTML = `
        <span class="conv-title"></span>
        <button class="conv-del" title="Delete" aria-label="Delete conversation">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
        </button>`;
      item.querySelector('.conv-title').textContent = conv.title;
      item.addEventListener('click', (e) => {
        if (e.target.closest('.conv-del')) return;
        Store.update({ activeConvId: conv.id });
        renderAll();
      });
      item.querySelector('.conv-del').addEventListener('click', (e) => {
        e.stopPropagation();
        if (confirm(`Delete conversation "${conv.title}"?`)) {
          Store.deleteConversation(conv.id);
          renderAll();
        }
      });
      item.addEventListener('dblclick', () => {
        const title = prompt('Rename conversation:', conv.title);
        if (title && title.trim()) {
          conv.title = title.trim().slice(0, 60);
          Store.update({});
          renderAll();
        }
      });
      els.convList.appendChild(item);
    }
  }

  function renderMessages() {
    const s = Store.getState();
    const conv = Store.getConversation(s.activeConvId);
    els.messages.innerHTML = '';

    if (!conv || conv.messages.length === 0) {
      els.messages.appendChild(els.welcome);
      els.welcome.hidden = false;
      maybeShowWelcomeNotice();
      return;
    }
    els.welcome.hidden = true;
    for (const m of conv.messages) {
      if (m.system) continue; // system messages not shown in the transcript
      els.messages.appendChild(renderMessageRow(conv.id, m));
    }
    scrollToBottom(true);
  }

  function maybeShowWelcomeNotice() {
    const s = Store.getState();
    if (!s.apiKey.trim()) {
      els.welcomeNotice.hidden = false;
      els.welcomeNotice.innerHTML =
        '⚙️ <strong>First step:</strong> open <strong>Settings</strong> (gear icon), paste your API key, ' +
        'and click <strong>Test Connection</strong> to load the available models.';
    } else {
      els.welcomeNotice.hidden = true;
    }
  }

  function renderMessageRow(convId, m) {
    const row = document.createElement('div');
    row.className = `msg-row ${m.role}`;

    const avatar = document.createElement('div');
    avatar.className = 'msg-avatar';
    avatar.textContent = m.role === 'user' ? 'U' : 'A';

    const body = document.createElement('div');
    body.className = 'msg-body';

    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble';

    if (m.role === 'assistant') {
      if (m.reasoning) {
        const thinking = document.createElement('details');
        thinking.className = 'thinking-block';
        const summary = document.createElement('summary');
        summary.textContent = 'Thinking';
        const body = document.createElement('div');
        body.className = 'thinking-body';
        body.textContent = m.reasoning;
        thinking.appendChild(summary);
        thinking.appendChild(body);
        bubble.appendChild(thinking);
      }
      const mdWrap = document.createElement('div');
      mdWrap.innerHTML = Markdown.renderMarkdown(m.content || '');
      bubble.appendChild(mdWrap);
      if (m.toolCalls && m.toolCalls.length) {
        const chips = document.createElement('div');
        chips.className = 'tool-chips';
        for (const tc of m.toolCalls) {
          const chip = document.createElement('div');
          chip.className = 'tool-chip';
          chip.innerHTML = `<span class="tool-icon">🔧</span><span class="tool-label">${escapeHtml(tc.name)}</span><span class="tool-out">${escapeHtml(String(tc.result || '').slice(0, 60))}${String(tc.result || '').length > 60 ? '…' : ''}</span>`;
          chips.appendChild(chip);
        }
        body.appendChild(chips);
      }
    } else {
      bubble.textContent = m.content || '';
    }

    body.appendChild(bubble);

    // meta row
    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    if (m.role === 'assistant' && m.content) {
      const copyBtn = document.createElement('button');
      copyBtn.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg> Copy';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(m.content);
          Toast.show('Message copied', 'success');
        } catch { Toast.show('Copy failed', 'error'); }
      });
      meta.appendChild(copyBtn);

      if (m.usage) {
        const usage = document.createElement('span');
        usage.className = 'msg-usage';
        usage.textContent = `${m.usage.total_tokens ?? '?'} tokens`;
        meta.appendChild(usage);
      }
    }
    if (m.role === 'user') {
      const editBtn = document.createElement('button');
      editBtn.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/></svg> Edit';
      editBtn.addEventListener('click', () => startEdit(row, convId, m));
      meta.appendChild(editBtn);

      const exportBtn = document.createElement('button');
      exportBtn.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg> Export';
      exportBtn.addEventListener('click', () => exportConversation(convId));
      meta.appendChild(exportBtn);
    }
    body.appendChild(meta);

    row.appendChild(avatar);
    row.appendChild(body);
    return row;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ------------------------------------------------------------------------
  // Model menu
  // ------------------------------------------------------------------------

  function toggleModelMenu() {
    const open = els.modelMenu.classList.toggle('open');
    if (open) {
      els.modelSearch.value = '';
      renderModelMenu();
      els.modelSearch.focus();
    }
  }

  function renderModelMenu() {
    const s = Store.getState();
    const q = els.modelSearch.value.trim().toLowerCase();
    els.modelMenuList.innerHTML = '';

    const candidates = new Map();
    for (const m of s.knownModels) candidates.set(m.id.toLowerCase(), m);
    candidates.set(s.model.toLowerCase(), { id: s.model, name: s.model, custom: true });

    for (const m of candidates.values()) {
      if (q && !m.id.toLowerCase().includes(q) && !m.name.toLowerCase().includes(q)) continue;
      const opt = document.createElement('div');
      opt.className = 'model-option' + (m.id === s.model ? ' active' : '');
      opt.innerHTML = `<span>${escapeHtml(m.name)}</span>${m.custom ? '<span class="mono">custom</span>' : ''}`;
      opt.addEventListener('click', () => {
        Store.update({ model: m.id });
        els.modelMenu.classList.remove('open');
        renderAll();
      });
      els.modelMenuList.appendChild(opt);
    }
    if (!els.modelMenuList.children.length) {
      els.modelMenuList.innerHTML = '<div class="model-option" style="opacity:0.5;cursor:default">No models — open Settings to fetch</div>';
    }
  }

  // ------------------------------------------------------------------------
  // Send / stream
  // ------------------------------------------------------------------------

  // Keep the most recent messages; fold older turns into a compact summary
  // so long conversations stay within the model's context window.
  const KEEP_RECENT = 20;
  const COMPACT_THRESHOLD = 24;

  function compactSummary(messages) {
    const userTopics = messages
      .filter((m) => m.role === 'user' && m.content)
      .map((m) => m.content.replace(/\s+/g, ' ').slice(0, 120));
    const assistantTopics = messages
      .filter((m) => m.role === 'assistant' && m.content)
      .map((m) => m.content.replace(/\s+/g, ' ').slice(0, 120));
    const lines = ['## Summary of earlier conversation'];
    if (userTopics.length) {
      lines.push('User asked about:');
      lines.push(...userTopics.slice(0, 10).map((t, i) => `${i + 1}. ${t}`));
    }
    if (assistantTopics.length) {
      lines.push('Arsvibe answered with:');
      lines.push(...assistantTopics.slice(0, 6).map((t, i) => `${i + 1}. ${t}`));
    }
    return lines.join('\n');
  }

  function buildMessages() {
    const conv = Store.getConversation(Store.getState().activeConvId);
    const s = Store.getState();
    const all = [];
    for (const m of conv.messages) {
      if (m.role === 'system') continue;
      all.push({ role: m.role, content: m.content });
    }

    let out = all;
    let compactNote = '';
    if (all.length > COMPACT_THRESHOLD) {
      const older = all.slice(0, all.length - KEEP_RECENT);
      const recent = all.slice(all.length - KEEP_RECENT);
      compactNote = compactSummary(older) + '\n\n';
      out = recent;
    }

    let system = conv?.systemPrompt || s.systemPrompt;

    // Agent overlay: when tools are enabled, instruct the model to plan,
    // act with tools and verify before answering.
    if (s.toolsEnabled) {
      system = `${system}\n\n${Store.AGENT_SYSTEM_PROMPT}`;
    }

    // Memory: fold the topics of earlier turns into the system prompt so the
    // agent retains context across a long session even if history is trimmed.
    if (s.memoryEnabled && conv) {
      const past = conv.messages
        .filter((m) => m.role === 'user' && m.content)
        .slice(0, 12)
        .map((m) => m.content.slice(0, 160));
      if (past.length) {
        system += '\n\n## Memory — topics discussed earlier in this conversation\n'
          + past.map((p, i) => `${i + 1}. ${p}`).join('\n');
      }
    }
    if (compactNote) {
      system = `${compactNote}${system}`;
    }
    return { out, system };
  }

  async function send(overrideText, opts) {
    const s = Store.getState();
    if (streaming) return;
    const forceTools = !!(opts && opts.forceTools);

    const text = (overrideText !== undefined ? overrideText : els.input.value).trim();
    if (!text) return;

    if (!s.apiKey.trim()) {
      Toast.show('Add your API key in Settings first', 'error');
      Settings.open();
      return;
    }
    if (!s.model.trim()) {
      Toast.show('Select a model in Settings first', 'error');
      Settings.open();
      return;
    }

    let conv = Store.getConversation(s.activeConvId);
    if (!conv) conv = Store.newConversation();

    els.input.value = '';
    autoGrow();

    Store.addMessage(conv.id, { role: 'user', content: text });
    const assistantMsg = { role: 'assistant', content: '', toolCalls: [] };
    Store.addMessage(conv.id, assistantMsg);

    const { out, system } = buildMessages();
    const assistantIndex = conv.messages.length - 1;

    await streamAssistant(conv.id, assistantIndex, out, system, assistantMsg, { forceTools });
  }

  async function regenerate() {
    if (streaming) return;
    const s = Store.getState();
    const conv = Store.getConversation(s.activeConvId);
    if (!conv || conv.messages.length < 2) return;

    // Drop the last assistant message and re-run from the last user message.
    let lastUser = null;
    for (let i = conv.messages.length - 1; i >= 0; i--) {
      if (conv.messages[i].role === 'user') { lastUser = i; break; }
    }
    if (lastUser === null) return;
    conv.messages.splice(lastUser + 1);
    Store.update({});
    renderMessages();

    const { out, system } = buildMessages();
    const assistantMsg = { role: 'assistant', content: '', toolCalls: [] };
    Store.addMessage(conv.id, assistantMsg);
    const assistantIndex = conv.messages.length - 1;
    await streamAssistant(conv.id, assistantIndex, out, system, assistantMsg);
  }

  /** Inline editing for user messages — saves and re-runs from that point. */
  function startEdit(row, convId, msg) {
    if (streaming) return;
    const conv = Store.getConversation(convId);
    if (!conv) return;
    const bubble = row.querySelector('.msg-bubble');
    if (!bubble) return;

    const editor = document.createElement('div');
    editor.className = 'msg-editor';

    const textarea = document.createElement('textarea');
    textarea.className = 'msg-editor-input';
    textarea.value = msg.content;
    textarea.rows = Math.max(2, Math.min(6, msg.content.split('\n').length + 1));

    const actions = document.createElement('div');
    actions.className = 'msg-editor-actions';
    const saveBtn = document.createElement('button');
    saveBtn.className = 'msg-editor-save';
    saveBtn.textContent = 'Save & send';
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'msg-editor-cancel';
    cancelBtn.textContent = 'Cancel';
    actions.appendChild(saveBtn);
    actions.appendChild(cancelBtn);

    editor.appendChild(textarea);
    editor.appendChild(actions);
    bubble.replaceWith(editor);
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);

    const cancel = () => {
      editor.replaceWith(bubble);
    };
    cancelBtn.addEventListener('click', cancel);
    textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); cancel(); }
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); saveBtn.click(); }
    });

    saveBtn.addEventListener('click', async () => {
      const newText = textarea.value.trim();
      if (!newText) return;
      msg.content = newText;
      // Drop everything after the edited message, then re-run from here.
      const idx = conv.messages.indexOf(msg);
      conv.messages.splice(idx + 1);
      Store.update({});
      editor.replaceWith(bubble);
      renderMessages();
      await send();
    });
  }

  function stop() {
    if (abortController) {
      abortController.abort();
      abortController = null;
    }
  }

  async function streamAssistant(convId, assistantIndex, messages, system, assistantMsg, opts) {
    const s = Store.getState();
    const forceTools = !!(opts && opts.forceTools);
    streaming = true;
    setStreamingUI(true);

    abortController = new AbortController();
    const state = { toolCalls: [] };

    // Render a live assistant bubble immediately.
    renderMessages();
    const liveRow = els.messages.lastElementChild;

    try {
      await API.chatStream({
        baseUrl: s.baseUrl,
        apiKey: s.apiKey,
        signal: abortController.signal,
        body: {
          model: s.model,
          messages,
          system,
          temperature: s.temperature,
          maxTokens: s.maxTokens,
          toolsEnabled: s.toolsEnabled || forceTools,
        },
        onEvent: (ev) => {
          if (ev.type === 'reasoning') {
            assistantMsg.reasoning = (assistantMsg.reasoning || '') + ev.content;
            Store.setMessageMeta(convId, assistantIndex, { reasoning: assistantMsg.reasoning });
            if (liveRow) updateThinkingBlock(liveRow, assistantMsg.reasoning);
            setStreamStage('thinking', state.toolCalls.length);
          } else if (ev.type === 'delta') {
            assistantMsg.content += ev.content;
            Store.setMessageContent(convId, assistantIndex, assistantMsg.content);
            if (liveRow) {
              const bubble = liveRow.querySelector('.msg-bubble');
              if (bubble) bubble.innerHTML = Markdown.renderMarkdown(assistantMsg.content);
            }
            setStreamStage('streaming', state.toolCalls.length);
            scrollToBottom();
          } else if (ev.type === 'tool_call') {
            const tc = { id: ev.id, name: ev.name, arguments: ev.arguments, result: null, status: 'running' };
            state.toolCalls.push(tc);
            assistantMsg.toolCalls = [...state.toolCalls];
            Store.setMessageMeta(convId, assistantIndex, { toolCalls: assistantMsg.toolCalls });
            addToolChip(liveRow, tc);
            setStreamStage('working', state.toolCalls.length);
          } else if (ev.type === 'tool_result') {
            const tc = state.toolCalls.find((t) => t.id === ev.id);
            if (tc) {
              tc.result = ev.content;
              tc.status = 'done';
              assistantMsg.toolCalls = [...state.toolCalls];
              Store.setMessageMeta(convId, assistantIndex, { toolCalls: assistantMsg.toolCalls });
              updateToolChip(liveRow, tc);
              setStreamStage('working', state.toolCalls.filter((t) => t.status === 'running').length);
            }
          } else if (ev.type === 'usage') {
            assistantMsg.usage = ev.usage;
            Store.setMessageMeta(convId, assistantIndex, { usage: ev.usage });
          } else if (ev.type === 'error') {
            throw new Error(ev.message || 'The model returned an error');
          }
        },
      });
    } catch (err) {
      if (err.name === 'AbortError') {
        assistantMsg.content += (assistantMsg.content ? '\n\n' : '') + '_[generation stopped]_';
        Store.setMessageContent(convId, assistantIndex, assistantMsg.content);
      } else {
        assistantMsg.content = assistantMsg.content || `**Error:** ${err.message}`;
        Store.setMessageContent(convId, assistantIndex, assistantMsg.content);
        Toast.show(err.message, 'error');
      }
    } finally {
      streaming = false;
      abortController = null;
      setStreamingUI(false);
      // Re-render the full message list to fix highlighting/meta.
      renderMessages();
    }
  }

  function updateThinkingBlock(row, reasoning) {
    if (!row) return;
    let block = row.querySelector('.thinking-block');
    if (!block) {
      block = document.createElement('details');
      block.className = 'thinking-block';
      const summary = document.createElement('summary');
      summary.textContent = 'Thinking';
      const body = document.createElement('div');
      body.className = 'thinking-body';
      block.appendChild(summary);
      block.appendChild(body);
      const bodyEl = row.querySelector('.msg-body');
      const bubble = row.querySelector('.msg-bubble');
      if (bodyEl && bubble) bodyEl.insertBefore(block, bubble);
    }
    const body = block.querySelector('.thinking-body');
    if (body) body.textContent = reasoning;
  }

  function addToolChip(row, tc) {
    if (!row) return;
    let chips = row.querySelector('.tool-chips');
    if (!chips) {
      chips = document.createElement('div');
      chips.className = 'tool-chips';
      const body = row.querySelector('.msg-body');
      body.insertBefore(chips, body.querySelector('.msg-bubble'));
    }
    const chip = document.createElement('div');
    chip.className = 'tool-chip running';
    chip.dataset.toolId = tc.id;
    chip.innerHTML = `<span class="tool-icon">🔧</span><span class="tool-label">${escapeHtml(tc.name)}</span><span class="tool-out">running…</span>`;
    chips.appendChild(chip);
  }

  function updateToolChip(row, tc) {
    if (!row) return;
    const chip = row.querySelector(`.tool-chip[data-tool-id="${CSS.escape(tc.id)}"]`);
    if (!chip) return;
    chip.classList.remove('running');
    const out = String(tc.result || '').slice(0, 60);
    chip.innerHTML = `<span class="tool-icon">✓</span><span class="tool-label">${escapeHtml(tc.name)}</span><span class="tool-out">${escapeHtml(out)}${String(tc.result || '').length > 60 ? '…' : ''}</span>`;
  }

  function setStreamingUI(on) {
    els.send.hidden = on;
    els.stop.hidden = !on;
    els.streamIndicator.hidden = !on;
    els.input.disabled = false;
    if (!on) {
      setStreamStage('working', 0);
      try {
        global.dispatchEvent(new CustomEvent('arsvibe:activity', {
          detail: { stage: 'idle', toolCount: 0, active: false },
        }));
      } catch { /* noop */ }
    }
  }

  /** Stage-aware streaming label: thinking → working → streaming. */
  function setStreamStage(stage, toolCount) {
    if (!els.streamText) return;
    const labels = { thinking: 'Thinking…', working: 'Working…', streaming: 'Responding…' };
    els.streamText.textContent = labels[stage] || 'Working…';
    if (els.streamTools) {
      const n = Number(toolCount) || 0;
      els.streamTools.hidden = n <= 0;
      els.streamTools.textContent = n > 0 ? `· ${n} tool${n > 1 ? 's' : ''}` : '';
    }
    // Notify the activity rail.
    try {
      global.dispatchEvent(new CustomEvent('arsvibe:activity', {
        detail: { stage, toolCount: Number(toolCount) || 0, active: true },
      }));
    } catch { /* noop */ }
  }

  function scrollToBottom(force) {
    const el = els.messages;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    if (force || nearBottom) el.scrollTop = el.scrollHeight;
  }

  // ------------------------------------------------------------------------
  // Export
  // ------------------------------------------------------------------------

  function exportConversation(convId) {
    const conv = Store.getConversation(convId);
    if (!conv) return;
    const lines = [`# ${conv.title}`, ''];
    for (const m of conv.messages) {
      if (m.system) continue;
      lines.push(`## ${m.role === 'user' ? '🧑 User' : '🤖 Arsvibe'}`, '', m.content, '');
    }
    download(`${conv.title.replace(/[^a-z0-9-_ ]/gi, '_').slice(0, 40)}.md`, lines.join('\n'), 'text/markdown');
  }

  function download(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
    Toast.show(`Downloaded ${filename}`, 'success');
  }

  // Expose for app.js
  global.Chat = { init, renderAll, send, regenerate, stop, exportConversation, buildMessages };
})(window);
