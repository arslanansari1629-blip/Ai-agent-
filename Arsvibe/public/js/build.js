/**
 * Arsvibe — Website Builder view.
 *
 * Shows websites the agent has built (via the build_website tool) in a
 * gallery + live preview workspace with desktop/mobile device toggle,
 * and lets you prompt the agent to build or modify a site.
 */
(function (global) {
  'use strict';

  const el = (id) => document.getElementById(id);

  let sites = [];
  let currentId = null;
  let device = 'desktop';

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function toast(msg, kind) {
    if (global.App && typeof global.App.toast === 'function') {
      global.App.toast(msg, kind);
      return;
    }
    const box = el('toast-container');
    if (!box) return;
    const t = document.createElement('div');
    t.className = `toast ${kind || ''}`.trim();
    t.textContent = msg;
    box.appendChild(t);
    setTimeout(() => t.remove(), 4500);
  }

  function previewUrl(id) {
    return `/sites/${encodeURIComponent(id)}/`;
  }

  function renderGallery() {
    const grid = el('sites-grid');
    if (!grid) return;
    grid.innerHTML = '';

    if (!sites.length) {
      const empty = document.createElement('div');
      empty.className = 'sites-empty';
      empty.innerHTML = `
        <div class="sites-empty-icon">🌐</div>
        <p>No websites yet.</p>
        <p class="sites-empty-hint">Describe a site below and Arsvibe will build it for you.</p>`;
      grid.appendChild(empty);
      return;
    }

    for (const site of sites) {
      const card = document.createElement('div');
      card.className = 'site-card' + (site.id === currentId ? ' active' : '');
      card.innerHTML = `
        <div class="site-card-thumb">
          <iframe src="${previewUrl(site.id)}" loading="lazy" title="${escapeHtml(site.name)}"></iframe>
        </div>
        <div class="site-card-body">
          <div class="site-card-name">${escapeHtml(site.name)}</div>
          ${site.description ? `<div class="site-card-desc">${escapeHtml(site.description)}</div>` : ''}
          <div class="site-card-meta">${site.fileCount} file(s) · ${new Date(site.updatedAt).toLocaleDateString()}</div>
          <div class="site-card-actions">
            <button class="site-card-btn" data-act="open" data-id="${escapeHtml(site.id)}">Open</button>
            <button class="site-card-btn" data-act="preview" data-id="${escapeHtml(site.id)}">Preview</button>
            <button class="site-card-btn danger" data-act="delete" data-id="${escapeHtml(site.id)}">Delete</button>
          </div>
        </div>`;
      grid.appendChild(card);
    }
  }

  function renderWorkspace() {
    const workspace = el('workspace');
    const preview = el('preview-frame');
    const placeholder = el('preview-placeholder');
    const siteName = el('preview-name');

    if (!currentId) {
      workspace.classList.remove('active');
      placeholder.hidden = false;
      preview.hidden = true;
      if (siteName) siteName.textContent = '';
      return;
    }
    workspace.classList.add('active');
    placeholder.hidden = true;
    preview.hidden = false;
    const site = sites.find((s) => s.id === currentId);
    if (siteName) siteName.textContent = site ? site.name : 'Preview';
    preview.src = previewUrl(currentId);
    applyDevice();
  }

  function applyDevice() {
    const frame = el('preview-frame');
    const toggleDesktop = el('device-desktop');
    const toggleMobile = el('device-mobile');
    if (!frame) return;
    frame.classList.toggle('mobile', device === 'mobile');
    if (toggleDesktop) toggleDesktop.classList.toggle('active', device === 'desktop');
    if (toggleMobile) toggleMobile.classList.toggle('active', device === 'mobile');
  }

  async function refresh() {
    try {
      const res = await API.listSites();
      if (res.ok) {
        sites = res.sites || [];
      } else {
        sites = [];
      }
      if (currentId && !sites.some((s) => s.id === currentId)) {
        currentId = null;
      }
      renderGallery();
      renderWorkspace();
    } catch {
      sites = [];
      renderGallery();
      renderWorkspace();
    }
  }

  async function requestBuild(text) {
    const prompt = (text || '').trim();
    if (!prompt) {
      toast('Describe the website you want to build.', 'error');
      return;
    }
    const cfg = Store.getState();
    if (!cfg.apiKey.trim()) {
      toast('Add your API key in Settings first.', 'error');
      Settings.open();
      return;
    }

    // Build requests always run with tools enabled so the agent can call
    // build_website / edit_website.
    await Chat.send(prompt, { forceTools: true });
    toast('Arsvibe is building your site…', 'success');

    // The site is saved when the agent calls build_website — poll briefly
    // for the new site to appear in the gallery.
    let found = false;
    for (let i = 0; i < 10 && !found; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      const res = await API.listSites();
      if (res.ok && res.sites.length > sites.length) {
        found = true;
        await refresh();
        const newest = res.sites[0];
        if (newest) selectSite(newest.id);
      }
    }
    if (!found) refresh();
  }

  function selectSite(id) {
    currentId = id;
    renderGallery();
    renderWorkspace();
  }

  function init() {
    refresh();

    const promptEl = el('build-prompt');
    const buildBtn = el('btn-build-site');
    const openBtn = el('btn-open-preview');

    if (buildBtn) {
      buildBtn.addEventListener('click', () => requestBuild(promptEl ? promptEl.value : ''));
    }
    if (promptEl) {
      promptEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          requestBuild(promptEl.value);
        }
      });
    }

    const deviceDesktop = el('device-desktop');
    const deviceMobile = el('device-mobile');
    if (deviceDesktop) deviceDesktop.addEventListener('click', () => { device = 'desktop'; applyDevice(); });
    if (deviceMobile) deviceMobile.addEventListener('click', () => { device = 'mobile'; applyDevice(); });

    if (openBtn) {
      openBtn.addEventListener('click', () => {
        if (currentId) window.open(previewUrl(currentId), '_blank', 'noopener');
        else toast('Select a site to preview first.', 'error');
      });
    }

    const gallery = el('sites-grid');
    if (gallery) {
      gallery.addEventListener('click', async (e) => {
        const btn = e.target.closest('.site-card-btn');
        if (!btn) {
          const card = e.target.closest('.site-card');
          if (card) selectSite(card.dataset.id || card.querySelector('[data-act="preview"]')?.dataset.id);
          return;
        }
        const act = btn.dataset.act;
        const id = btn.dataset.id;
        if (act === 'preview') {
          selectSite(id);
        } else if (act === 'open') {
          window.open(previewUrl(id), '_blank', 'noopener');
        } else if (act === 'delete') {
          const site = sites.find((s) => s.id === id);
          if (confirm(`Delete "${site ? site.name : id}"? This cannot be undone.`)) {
            const res = await API.deleteSite(id);
            if (res.ok) {
              toast('Site deleted.', 'success');
              if (currentId === id) currentId = null;
              await refresh();
            } else {
              toast('Delete failed.', 'error');
            }
          }
        }
      });
    }

    // Also refresh the gallery when a new chat build finishes.
    const unsub = Store.subscribe(() => {
      // Light refresh on any state change while the build view is visible.
      refresh();
    });
  }

  global.BuildUI = {
    init,
    refresh,
    selectSite,
    requestBuild,
  };
})(window);
