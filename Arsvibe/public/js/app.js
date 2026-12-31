/**
 * Arsvibe — app bootstrap: toasts, theme, sidebar, keyboard shortcuts.
 */
(function (global) {
  'use strict';

  // ------------------------------------------------------------------------
  // Toast
  // ------------------------------------------------------------------------
  function showToast(text, kind) {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    toast.className = `toast ${kind || ''}`;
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
  }

  function toggleTheme() {
    const next = Store.getState().theme === 'dark' ? 'light' : 'dark';
    Store.update({ theme: next });
    applyTheme(next);
  }

  // ------------------------------------------------------------------------
  // Sidebar
  // ------------------------------------------------------------------------
  function initSidebar() {
    const sidebar = document.getElementById('sidebar');
    const toggle = document.getElementById('sidebar-toggle');
    const toggleM = document.getElementById('sidebar-toggle-m');
    const doToggle = () => sidebar.classList.toggle('collapsed');
    toggle.addEventListener('click', doToggle);
    if (toggleM) toggleM.addEventListener('click', doToggle);
  }

  // ------------------------------------------------------------------------
  // Boot
  // ------------------------------------------------------------------------
  function boot() {
    const s = Store.getState();
    applyTheme(s.theme);

    document.getElementById('btn-theme').addEventListener('click', toggleTheme);
    initSidebar();

    Store.subscribe((state) => {
      applyTheme(state.theme);
    });

    // Keyboard shortcuts: Cmd/Ctrl+K → settings, Cmd/Ctrl+/ → focus composer
    document.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        Settings.open();
      }
      if ((e.metaKey || e.ctrlKey) && e.key === '/') {
        e.preventDefault();
        document.getElementById('composer-input').focus();
      }
    });

    // initial render
    Chat.init();
    Settings.init();
    Chat.renderAll();
    Settings.updateConnectionStatus('idle');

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
})(window);
