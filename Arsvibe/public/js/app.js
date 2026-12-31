/**
 * Arsvibe — app bootstrap: toasts, theme, sidebar, model sync, keyboard
 * shortcuts, and scroll-to-bottom handling.
 */
(function (global) {
  'use strict';

  // ------------------------------------------------------------------------
  // Toast
  // ------------------------------------------------------------------------
  function showToast(text, kind) {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    toast.className = `toast ${kind || ''}`.trim();
    toast.textContent = text;
    container.appendChild(toast);
    setTimeout(() => {
      toast.style.transition = 'opacity 0.3s ease, transform 0.3s ease';
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(8px)';
      setTimeout(() => toast.remove(), 320);
    }, 3200);
  }

  // ------------------------------------------------------------------------
  // Theme
  // ------------------------------------------------------------------------
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    const prismTheme = document.getElementById('prism-theme');
    if (prismTheme) {
      prismTheme.href = theme === 'light' ? '/vendor/prism-coy.css' : '/vendor/prism-okaidia.css';
    }
    // Swap the sun/moon icon in the sidebar button.
    const sun = document.querySelector('#btn-theme .icon-sun');
    const moon = document.querySelector('#btn-theme .icon-moon');
    if (sun && moon) {
      sun.style.display = theme === 'light' ? 'block' : 'none';
      moon.style.display = theme === 'light' ? 'none' : 'block';
    }
  }

  function toggleTheme() {
    const next = Store.getState().theme === 'dark' ? 'light' : 'dark';
    Store.update({ theme: next });
    applyTheme(next);
  }

  // ------------------------------------------------------------------------
  // Views (Chat / Build)
  // ------------------------------------------------------------------------
  function switchView(name) {
    const viewChat = document.getElementById('view-chat');
    const viewBuild = document.getElementById('view-build');
    if (name === 'build') {
      viewChat.hidden = true;
      viewBuild.hidden = false;
      if (global.BuildUI && BuildUI.refresh) BuildUI.refresh();
    } else {
      viewChat.hidden = false;
      viewBuild.hidden = true;
    }
    document.querySelectorAll('.nav-tab').forEach((tab) => {
      const on = tab.dataset.view === name;
      tab.classList.toggle('active', on);
      tab.classList.toggle('is-active', on);
    });
    // Collapse the sidebar on mobile when switching views.
    if (window.matchMedia && window.matchMedia('(max-width: 820px)').matches) {
      document.getElementById('sidebar').classList.add('collapsed');
    }
  }

  // ------------------------------------------------------------------------
  // Activity rail — live agent status (stage, tools, model)
  // ------------------------------------------------------------------------
  function initActivityRail() {
    const stageEl = document.getElementById('activity-stage');
    const toolsEl = document.getElementById('activity-tools');
    const dotEl = document.getElementById('activity-dot');
    const modelEl = document.getElementById('activity-model');
    const countEl = document.getElementById('activity-toolcount');
    const modeEl = document.getElementById('activity-mode');

    const labels = { thinking: 'Thinking', working: 'Working', streaming: 'Responding', idle: 'Idle' };

    const onActivity = (e) => {
      const d = (e && e.detail) || {};
      const stage = d.stage || 'idle';
      const active = d.active !== false;
      if (stageEl) stageEl.textContent = labels[stage] || 'Idle';
      if (dotEl) dotEl.classList.toggle('live', active);
      if (countEl) countEl.textContent = String(d.toolCount || 0);
      if (toolsEl) {
        toolsEl.innerHTML = '';
        const n = Number(d.toolCount) || 0;
        for (let i = 0; i < n; i += 1) {
          const bar = document.createElement('div');
          bar.className = 'activity-tool';
          bar.textContent = 'tool · running';
          toolsEl.appendChild(bar);
        }
      }
    };
    global.addEventListener('arsvibe:activity', onActivity);

    const onStore = () => {
      const s = Store.getState();
      if (modelEl) modelEl.textContent = s.model || '';
      if (modeEl) modeEl.textContent = s.toolsEnabled ? 'Agent' : 'Chat';
    };
    onStore();
    if (Store.subscribe) Store.subscribe(onStore);
  }

  // ------------------------------------------------------------------------
  // Sidebar
  // ------------------------------------------------------------------------
  function initSidebar() {
    const sidebar = document.getElementById('sidebar');
    const drawer = document.getElementById('conv-drawer');
    const collapse = document.getElementById('btn-collapse');
    const open = document.getElementById('sidebar-open');
    const close = document.getElementById('sidebar-close');
    const drawerClose = document.getElementById('conv-drawer-close');
    if (collapse) collapse.addEventListener('click', () => {
      sidebar.classList.toggle('collapsed');
      drawer.classList.toggle('open');
    });
    if (open) open.addEventListener('click', () => {
      sidebar.classList.remove('collapsed');
      drawer.classList.add('open');
    });
    if (close) close.addEventListener('click', () => {
      sidebar.classList.add('collapsed');
      drawer.classList.remove('open');
    });
    if (drawerClose) drawerClose.addEventListener('click', () => {
      sidebar.classList.add('collapsed');
      drawer.classList.remove('open');
    });
    // Show the drawer by default on desktop.
    if (!window.matchMedia || !window.matchMedia('(max-width: 1080px)').matches) {
      drawer.classList.add('open');
    }
  }

  // ------------------------------------------------------------------------
  // Scroll-to-bottom button
  // ------------------------------------------------------------------------
  function initScrollButton() {
    const btn = document.getElementById('btn-scroll-bottom');
    const messages = document.getElementById('messages');
    if (!btn || !messages) return;
    const update = () => {
      const nearBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 160;
      btn.hidden = nearBottom;
    };
    messages.addEventListener('scroll', update, { passive: true });
    btn.addEventListener('click', () => {
      messages.scrollTo({ top: messages.scrollHeight, behavior: 'smooth' });
    });
    update();
    return update;
  }

  // ------------------------------------------------------------------------
  // Model sync (header badge)
  // ------------------------------------------------------------------------
  function syncModels() {
    const s = Store.getState();
    const available = Store.filteredModels();
    const known = available.map((m) => m.id);
    // If the current model is no longer in the allowed list, fall back to the
    // first available one (or keep a custom id that was manually typed).
    if (known.length && !known.includes(s.model)) {
      Store.update({ model: known[0] });
    }
  }

  // ------------------------------------------------------------------------
  // Boot
  // ------------------------------------------------------------------------
  function boot() {
    const s = Store.getState();
    applyTheme(s.theme);

    // Nav tabs
    document.querySelectorAll('.nav-tab').forEach((tab) => {
      tab.addEventListener('click', () => switchView(tab.dataset.view));
    });

    // Theme + sidebar + scroll button
    document.getElementById('btn-theme').addEventListener('click', toggleTheme);
    initSidebar();
    initActivityRail();
    initScrollButton();

    // Refresh button in the Build view
    const refreshBtn = document.getElementById('btn-refresh-sites');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        if (global.BuildUI && BuildUI.refresh) BuildUI.refresh();
      });
    }

    // Settings via keyboard
    document.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        Settings.open();
      }
      if ((e.metaKey || e.ctrlKey) && e.key === '/') {
        e.preventDefault();
        const input = document.getElementById('composer-input');
        if (input) input.focus();
      }
      if (e.key === 'Escape') {
        const menu = document.getElementById('model-menu');
        if (menu) menu.classList.remove('open');
      }
    });

    // Initial render
    Chat.init();
    Settings.init();
    BuildUI.init();
    Chat.renderAll();
    Settings.updateConnectionStatus('idle');
    syncModels();
    switchView('chat');

    // Keep the model list fresh whenever the store changes.
    Store.subscribe(syncModels);

    // If the user already configured a key, auto-test once for the badge.
    if (s.apiKey.trim()) {
      API.testConnection(s.baseUrl, s.apiKey)
        .then((result) => {
          if (result.ok) Settings.updateConnectionStatus('ok');
          else Settings.updateConnectionStatus('err');
        })
        .catch(() => { /* keep idle */ });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  global.Toast = { show: showToast };
  global.App = { toast: showToast, applyTheme, switchView };
})(window);
