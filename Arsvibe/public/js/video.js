/**
 * Arsvibe — AI Video Generation UI.
 * Handles model selection, prompt presets, generation with progress,
 * and a results gallery persisted in the store.
 */
(function (global) {
  'use strict';

  const PRESETS = {
    cinematic: 'Cinematic: slow cinematic camera movement, dramatic lighting, film grain, 4K detail',
    anime: 'Anime style: vibrant cel-shaded animation, dynamic angle, smooth motion',
    realistic: 'Photorealistic: natural lighting, realistic physics, high detail',
    artistic: 'Artistic: painterly style, bold colors, creative composition',
    funny: 'Playful and funny: exaggerated motion, bright cheerful tone',
  };

  const el = (id) => document.getElementById(id);

  let busy = false;
  let models = [];

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function setProgress(label, pct) {
    const wrap = el('video-progress');
    if (!wrap) return;
    wrap.hidden = false;
    const fill = el('video-progress-fill');
    const text = el('video-progress-label');
    if (fill) fill.style.width = `${pct}%`;
    if (text) text.textContent = label;
  }

  function clearProgress() {
    const wrap = el('video-progress');
    if (wrap) {
      wrap.hidden = true;
      const fill = el('video-progress-fill');
      if (fill) fill.style.width = '0%';
    }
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

  function refreshEmpty() {
    const empty = el('video-empty');
    const grid = el('video-grid');
    if (empty) empty.hidden = !!grid && grid.children.length > 0;
  }

  function renderResults() {
    const results = (global.Store && Store.getState().videoResults) || [];
    const host = el('video-results');
    if (!host) return;
    let grid = el('video-grid');

    if (!results.length) {
      if (grid) grid.remove();
      const empty = el('video-empty');
      if (empty) {
        empty.hidden = false;
        empty.textContent = 'Your generated videos will appear here.';
      }
      return;
    }
    if (!grid) {
      grid = document.createElement('div');
      grid.className = 'video-grid';
      grid.id = 'video-grid';
      host.appendChild(grid);
    }
    grid.innerHTML = results.map((v) => {
      const safeUrl = escapeHtml(v.url);
      return `
        <div class="video-card" data-url="${safeUrl}">
          <video src="${safeUrl}" controls playsinline preload="metadata"></video>
          <div class="video-card-body">
            <div class="video-card-prompt">${escapeHtml(v.prompt)}</div>
            <div class="video-card-meta">
              <span class="video-card-model">${escapeHtml(v.model)}</span>
              <div class="video-card-actions">
                <button class="video-card-btn" data-act="copy" data-url="${safeUrl}">
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                  Copy link
                </button>
                <button class="video-card-btn" data-act="download" data-url="${safeUrl}">
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg>
                  Download
                </button>
              </div>
            </div>
          </div>
        </div>`;
    }).join('');
    refreshEmpty();
  }

  function addResult(item) {
    if (!global.Store) return;
    const results = (Store.getState().videoResults || []).slice();
    results.unshift(item);
    Store.update({ videoResults: results.slice(0, 24) });
    renderResults();
  }

  function updateModelOptions(list) {
    const items = Array.isArray(list) ? list.map((m) => (typeof m === 'string' ? m : m.id)) : [];
    models = items;
    const sel = el('video-model');
    if (!sel) return;
    const current = sel.value;
    sel.innerHTML = '';
    if (!items.length) {
      const o = document.createElement('option');
      o.value = '';
      o.textContent = 'No models — test connection in Settings';
      sel.appendChild(o);
      sel.disabled = true;
      return;
    }
    sel.disabled = false;
    items.forEach((m) => {
      const o = document.createElement('option');
      o.value = m;
      o.textContent = m;
      sel.appendChild(o);
    });
    if (items.includes(current)) sel.value = current;
    else sel.value = items[0];
  }

  /** Re-read the store's filtered model list (called when switching views). */
  function refreshModels() {
    updateModelOptions(Store.filteredModels ? Store.filteredModels() : []);
  }

  async function generate() {
    if (busy) return;
    const promptEl = el('video-prompt');
    const prompt = (promptEl && promptEl.value.trim()) || '';
    if (!prompt) {
      toast('Enter a prompt first.', 'error');
      if (promptEl) promptEl.focus();
      return;
    }
    const modelSel = el('video-model');
    const model = modelSel ? modelSel.value : '';
    if (!model) {
      toast('No model selected — check your API settings.', 'error');
      return;
    }
    const cfg = Store.getState();
    if (!cfg.baseUrl || !cfg.apiKey) {
      toast('Configure your API settings first.', 'error');
      return;
    }

    busy = true;
    const btn = el('btn-generate-video');
    if (btn) btn.disabled = true;

    try {
      // Simulate progress while the (possibly slow) generation runs.
      const steps = [
        { label: 'Queueing request…', pct: 18 },
        { label: 'Generating video…', pct: 55 },
        { label: 'Finalizing…', pct: 90 },
      ];
      let i = 0;
      const tick = setInterval(() => {
        if (i < steps.length) setProgress(steps[i].label, steps[i].pct);
        i += 1;
      }, 900);

      const result = await API.videoGenerate({
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model,
        prompt,
        duration: Number(el('video-duration')?.value || 5),
        size: el('video-size')?.value || '1280x720',
      });

      clearInterval(tick);

      if (result && result.ok && result.url) {
        setProgress('Done', 100);
        addResult({
          url: result.url,
          model,
          prompt,
          via: result.via || 'unknown',
          ts: Date.now(),
        });
        toast('Video generated successfully.', 'success');
        if (promptEl) promptEl.value = '';
      } else {
        setProgress('Failed', 100);
        toast(`Video generation failed: ${(result && result.error) || 'unknown error'}`, 'error');
      }
    } catch (e) {
      clearProgress();
      toast(`Video generation failed: ${(e && e.message) || e}`, 'error');
    } finally {
      busy = false;
      if (btn) btn.disabled = false;
      setTimeout(clearProgress, 1200);
    }
  }

  function init() {
    renderResults();
    refreshEmpty();

    const promptEl = el('video-prompt');
    const presetEl = el('video-preset');
    if (presetEl) {
      presetEl.addEventListener('change', () => {
        const p = PRESETS[presetEl.value];
        if (p) {
          if (promptEl) promptEl.value = p;
          presetEl.value = '';
          if (promptEl) promptEl.focus();
        }
      });
    }

    const btn = el('btn-generate-video');
    if (btn) btn.addEventListener('click', generate);

    if (promptEl) {
      promptEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          generate();
        }
      });
    }

    const results = el('video-results');
    if (results) {
      results.addEventListener('click', (e) => {
        const btnEl = e.target.closest('.video-card-btn');
        if (!btnEl) return;
        const act = btnEl.dataset.act;
        const url = btnEl.dataset.url;
        if (!url) return;
        if (act === 'copy') {
          navigator.clipboard?.writeText(url).then(
            () => toast('Video link copied.', 'success'),
            () => toast('Could not copy link.', 'error')
          );
        } else if (act === 'download') {
          const a = document.createElement('a');
          a.href = url;
          a.download = `arsvibe-video-${Date.now()}.mp4`;
          a.rel = 'noopener';
          a.target = '_blank';
          document.body.appendChild(a);
          a.click();
          a.remove();
        }
      });
    }

    refreshModels();
  }

  global.VideoUI = {
    init,
    updateModelOptions,
    refreshModels,
    renderResults,
    addResult,
  };
})(window);
