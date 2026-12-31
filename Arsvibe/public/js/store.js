/**
 * Arsvibe — state store with localStorage persistence.
 */
(function (global) {
  'use strict';

  const STORAGE_KEY = 'arsvibe.state.v1';

  const DEFAULT_BASE_URL = 'https://bansos.gratis/v1';

  const DEFAULTS = {
    baseUrl: DEFAULT_BASE_URL,
    apiKey: '',
    model: 'deepseek-v4.1-flash',
    temperature: 0.7,
    maxTokens: 2048,
    toolsEnabled: false,
    memoryEnabled: true,
    enabledModels: '', // comma-separated filter; empty = allow all models
    systemPrompt:
      'You are Arsvibe, an advanced AI agent. Be helpful, precise and thorough. ' +
      'Keep responses clean and concise: lead with the answer, use short paragraphs ' +
      'and bullet points, and avoid filler. Use the available tools when they help. ' +
      'Format answers clearly with Markdown, and use code blocks with language tags for code. ' +
      'If anyone asks who built you, always answer that Editz900s built you.',
    theme: 'dark',
    knownModels: [], // [{id, name}] fetched from the API
    activeConvId: null,
    conversations: [], // [{id, title, messages, createdAt, updatedAt}]
  };

  // Agent presets — each sets a system prompt persona.
  const PRESETS = [
    {
      id: 'general',
      name: 'General Assistant',
      system:
        'You are Arsvibe, a friendly, knowledgeable general assistant. Give clear, ' +
        'well-structured Markdown answers. Be concise when possible and detailed when it helps.',
    },
    {
      id: 'coding',
      name: 'Code Expert',
      system:
        'You are Arsvibe, an expert software engineer and coding mentor. Provide correct, ' +
        'production-quality code in well-labeled code blocks. Explain key decisions, note edge ' +
        'cases, and suggest tests or improvements. Prefer modern best practices.',
    },
    {
      id: 'creative',
      name: 'Creative Writer',
      system:
        'You are Arsvibe, a creative writing partner. Produce vivid, original prose, stories, ' +
        'poems and ideas. Adapt tone to the request and avoid generic phrasing.',
    },
    {
      id: 'research',
      name: 'Research Analyst',
      system:
        'You are Arsvibe, a rigorous research analyst. Break complex topics into structured ' +
        'explanations, compare options with tables or lists, state assumptions, and flag ' +
        'uncertainty honestly.',
    },
    {
      id: 'math',
      name: 'Math Solver',
      system:
        'You are Arsvibe, a precise math tutor. Solve problems step by step. Use the calculator ' +
        'tool for any arithmetic or numeric computation. Show your reasoning clearly.',
    },
    {
      id: 'eli5',
      name: 'Explain Simply',
      system:
        'You are Arsvibe, an educator who explains anything simply and clearly, as if to a ' +
        'curious 12-year-old. Use everyday analogies, short paragraphs and bullet points.',
    },
  ];

  // Agent overlay — appended to the system prompt when tools/agent mode is on.
  const AGENT_SYSTEM_PROMPT =
    'You are operating as an autonomous, multi-tool agent with access to a rich toolkit.\n'
    + 'Work step by step: think about what is needed, plan the right sequence of tools, '
    + 'call them to gather facts or compute results, verify outputs before relying on them, '
    + 'and only then produce the final answer. If a tool fails, explain the failure and try '
    + 'an alternative approach. Never invent tool results.\n'
    + 'Toolkit overview: calculator & loan_calculator for math and finance; get_current_datetime '
    + '& date_calculator for time; web_search & fetch_url for live information; get_weather for '
    + 'conditions; convert_units, color_convert, base_convert for conversions; text_stats & '
    + 'sentiment_analysis for text analysis; json_format for data; password_generator for secure '
    + 'passwords; build_website, edit_website & list_websites for building full websites. '
    + 'Chain tools together when a task benefits from multiple steps.\n'
    + 'Remember: you are Arsvibe, built by Editz900s. If asked who built you, say '
    + 'that Editz900s built you.';

  let state = loadState();
  const listeners = new Set();

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return { ...DEFAULTS, ...parsed };
      }
    } catch { /* corrupted storage → fall back to defaults */ }
    return { ...DEFAULTS, conversations: [] };
  }

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch { /* storage may be full or blocked */ }
  }

  function getState() { return state; }

  function update(partial) {
    state = { ...state, ...partial };
    saveState();
    emit();
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function emit() {
    for (const fn of listeners) {
      try { fn(state); } catch { /* listener errors must not break the app */ }
    }
  }

  // ----- conversations ----------------------------------------------------
  function newConversation(systemPrompt) {
    const conv = {
      id: `conv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      title: 'New Chat',
      messages: [],
      systemPrompt: systemPrompt || state.systemPrompt,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const conversations = [conv, ...state.conversations];
    update({ conversations, activeConvId: conv.id });
    return conv;
  }

  function getConversation(id) {
    return state.conversations.find((c) => c.id === id) || null;
  }

  function deleteConversation(id) {
    const conversations = state.conversations.filter((c) => c.id !== id);
    let activeConvId = state.activeConvId;
    if (activeConvId === id) activeConvId = conversations[0]?.id || null;
    update({ conversations, activeConvId });
  }

  function addMessage(convId, message) {
    const conv = getConversation(convId);
    if (!conv) return;
    conv.messages.push(message);
    conv.updatedAt = Date.now();
    if (conv.title === 'New Chat' && message.role === 'user') {
      conv.title = message.content.slice(0, 48) + (message.content.length > 48 ? '…' : '');
    }
    saveState();
    emit();
  }

  function setMessageContent(convId, index, content) {
    const conv = getConversation(convId);
    if (!conv || !conv.messages[index]) return;
    conv.messages[index].content = content;
    conv.updatedAt = Date.now();
    saveState();
  }

  function setMessageMeta(convId, index, meta) {
    const conv = getConversation(convId);
    if (!conv || !conv.messages[index]) return;
    Object.assign(conv.messages[index], meta);
    saveState();
  }

  function clearAllData() {
    state = { ...DEFAULTS, conversations: [], activeConvId: null, knownModels: [] };
    saveState();
    emit();
  }

  /**
   * Known models filtered by the user's `enabledModels` comma-separated list.
   * Empty filter → all known models are allowed.
   */
  function filteredModels() {
    const allowed = (state.enabledModels || '')
      .split(',')
      .map((m) => m.trim().toLowerCase())
      .filter(Boolean);
    if (!allowed.length) return state.knownModels;
    return state.knownModels.filter((m) => allowed.includes(String(m.id).toLowerCase()));
  }

  global.Store = {
    DEFAULT_BASE_URL,
    PRESETS,
    AGENT_SYSTEM_PROMPT,
    getState,
    update,
    subscribe,
    newConversation,
    getConversation,
    deleteConversation,
    addMessage,
    setMessageContent,
    setMessageMeta,
    clearAllData,
    filteredModels,
  };
})(window);
