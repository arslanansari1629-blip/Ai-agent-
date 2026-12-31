/**
 * Arsvibe — markdown rendering: marked → sanitization → Prism highlight →
 * code-block UI enhancement (language label + copy button).
 */
(function (global) {
  'use strict';

  // Tags/attributes allowed after sanitization (whitelist).
  const ALLOWED_TAGS = new Set([
    'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'strong', 'em', 'b', 'i', 'u', 's', 'del', 'mark', 'sub', 'sup',
    'ul', 'ol', 'li', 'a', 'code', 'pre', 'blockquote', 'table',
    'thead', 'tbody', 'tr', 'th', 'td', 'div', 'span', 'img', 'sup',
  ]);

  const ALLOWED_ATTRS = new Set(['href', 'title', 'class', 'alt', 'src', 'colspan', 'rowspan']);

  function sanitize(html) {
    const doc = new DOMParser().parseFromString(`<div id="root">${html}</div>`, 'text/html');
    const root = doc.getElementById('root');

    const walk = (node) => {
      const children = [...node.childNodes];
      for (const child of children) {
        if (child.nodeType === Node.ELEMENT_NODE) {
          const tag = child.tagName.toLowerCase();
          if (!ALLOWED_TAGS.has(tag)) {
            // Unwrap disallowed elements but keep their text content.
            const text = doc.createTextNode(child.textContent || '');
            node.replaceChild(text, child);
            continue;
          }
          for (const attr of [...child.attributes]) {
            const name = attr.name.toLowerCase();
            const value = attr.value || '';
            if (!ALLOWED_ATTRS.has(name)) {
              child.removeAttribute(attr.name);
              continue;
            }
            if (name === 'href' || name === 'src') {
              if (/^\s*javascript:/i.test(value)) child.removeAttribute(attr.name);
            }
          }
          if (tag === 'a' && child.getAttribute('href')) {
            child.setAttribute('rel', 'noopener noreferrer');
          }
          walk(child);
        } else if (child.nodeType === Node.COMMENT_NODE) {
          node.removeChild(child);
        }
      }
    };
    walk(root);
    return root.innerHTML;
  }

  function enhanceCodeBlocks(container) {
    const pres = container.querySelectorAll('pre > code');
    pres.forEach((code) => {
      const pre = code.parentElement;
      if (!pre || pre.dataset.enhanced) return;
      pre.dataset.enhanced = '1';

      // Language label
      let lang = 'text';
      const classMatch = code.className.match(/language-([\w-]+)/);
      if (classMatch) lang = classMatch[1];

      const wrapper = document.createElement('div');
      wrapper.className = 'code-block';

      const langLabel = document.createElement('div');
      langLabel.className = 'code-lang';
      langLabel.textContent = lang;

      const copyBtn = document.createElement('button');
      copyBtn.className = 'copy-code';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(code.textContent);
          copyBtn.textContent = 'Copied!';
          setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1500);
        } catch { /* clipboard may be blocked */ }
      });

      pre.parentNode.insertBefore(wrapper, pre);
      wrapper.appendChild(pre);
      wrapper.insertBefore(langLabel, pre);
      wrapper.insertBefore(copyBtn, pre);
    });
  }

  function renderMarkdown(text) {
    const raw = marked.parse(String(text || ''), {
      gfm: true,
      breaks: true,
      headerIds: false,
      mangle: false,
    });
    const safe = sanitize(raw);
    const wrap = document.createElement('div');
    wrap.innerHTML = `<div class="md">${safe}</div>`;
    try {
      Prism.highlightAllUnder(wrap);
    } catch { /* highlighting is cosmetic; never break rendering */ }
    enhanceCodeBlocks(wrap);
    return wrap.innerHTML;
  }

  global.Markdown = { renderMarkdown };
})(window);
