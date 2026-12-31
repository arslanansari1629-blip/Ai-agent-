/**
 * Arsvibe — generated-website store.
 *
 * The agent's build_website / edit_website tools save static sites here.
 * Sites live in an in-memory map (works on Cloudflare Workers) and, when a
 * filesystem is available (Express/Node), are also persisted to
 * <root>/sites/<id>/ so they survive restarts.
 *
 * Platform-agnostic: fs/path are loaded lazily and only when a Node
 * filesystem is actually available. On Workers the in-memory store is the
 * only store, and the module loads cleanly (no __dirname at module scope).
 *
 * A site is a map of relative path → file content, e.g.
 *   { 'index.html': '...', 'styles.css': '...', 'app.js': '...' }
 */
'use strict';

const MAX_SITES = 50;
const MAX_FILES_PER_SITE = 25;
const MAX_FILE_BYTES = 256 * 1024;

/** UTF-8 byte length without depending on Buffer (absent on Workers). */
function byteLength(str) {
  if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') {
    return Buffer.byteLength(str, 'utf8');
  }
  try {
    return new TextEncoder().encode(str).length;
  } catch {
    return str.length; // last-resort approximation
  }
}

// siteId → { id, name, description, files: { path: content }, createdAt, updatedAt }
const sites = new Map();

// Lazy, guarded filesystem access — null on platforms without fs (Workers).
let _fs = null;
let _path = null;
let _sitesDir = null;

function getFs() {
  if (_fs !== null) return _fs;
  try {
    // Node/CommonJS runtime (Express). On Workers, require is unavailable.
    const req = (typeof require === 'function') ? require : null;
    if (req) {
      _fs = req('fs');
      _path = req('path');
    } else {
      _fs = null;
    }
  } catch {
    _fs = null;
  }
  return _fs;
}

/** Absolute sites dir on Node, or null on Workers. */
function getSitesDir() {
  if (_sitesDir !== null) return _sitesDir;
  const fs = getFs();
  if (!fs || !_path) { _sitesDir = null; return null; }
  try {
    // __dirname exists on Node CJS; Workers bundle ESM so guard with typeof.
    const base = (typeof __dirname !== 'undefined') ? __dirname : process.cwd();
    _sitesDir = _path.join(base, '..', 'sites');
  } catch {
    _sitesDir = null;
  }
  return _sitesDir;
}

function newId() {
  return `site_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function ensureDir() {
  const fs = getFs();
  const dir = getSitesDir();
  if (!fs || !dir) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // No filesystem — in-memory only.
  }
}

function persist(site) {
  const fs = getFs();
  const base = getSitesDir();
  if (!fs || !base) return; // Workers: in-memory only.
  try {
    const dir = _path.join(base, site.id);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    for (const [rel, content] of Object.entries(site.files)) {
      const filePath = _path.join(dir, rel);
      const resolved = _path.resolve(filePath);
      if (!resolved.startsWith(_path.resolve(dir))) continue; // path traversal guard
      fs.mkdirSync(_path.dirname(resolved), { recursive: true });
      fs.writeFileSync(resolved, content);
    }
  } catch {
    // Persistence is best-effort; the in-memory copy is the source of truth.
  }
}

function listSites() {
  return [...sites.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      fileCount: Object.keys(s.files).length,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    }));
}

function getSite(id) {
  return sites.get(id) || null;
}

/**
 * Create or update a site. Returns { ok, site } or { ok: false, error }.
 * Validates file count/size and normalizes paths.
 */
function saveSite({ id, name, description, files }) {
  const cleanName = String(name || 'Untitled site').slice(0, 80);
  const cleanDesc = String(description || '').slice(0, 200);

  if (!files || typeof files !== 'object' || !Object.keys(files).length) {
    return { ok: false, error: 'No files provided.' };
  }
  const entries = Object.entries(files).slice(0, MAX_FILES_PER_SITE);
  if (Object.keys(files).length > MAX_FILES_PER_SITE) {
    return { ok: false, error: `Too many files (max ${MAX_FILES_PER_SITE}).` };
  }

  const normalized = {};
  for (const [rel, content] of entries) {
    const cleanRel = String(rel).replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('..') || cleanRel.startsWith('/')) {
      return { ok: false, error: `Invalid file path: ${rel}` };
    }
    if (byteLength(String(content)) > MAX_FILE_BYTES) {
      return { ok: false, error: `File too large: ${rel}` };
    }
    normalized[cleanRel] = String(content);
  }
  if (!normalized['index.html'] && !normalized['index.htm']) {
    return { ok: false, error: 'A site must include an index.html file.' };
  }

  const siteId = id && sites.has(id) ? id : (id || newId());
  const now = Date.now();
  const existing = sites.get(siteId);
  const site = {
    id: siteId,
    name: cleanName,
    description: cleanDesc,
    files: normalized,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };

  // Cap total sites — drop the oldest.
  if (!existing && sites.size >= MAX_SITES) {
    const oldest = [...sites.values()].sort((a, b) => a.updatedAt - b.updatedAt)[0];
    if (oldest) {
      sites.delete(oldest.id);
      const fs = getFs();
      const base = getSitesDir();
      if (fs && base) {
        try { fs.rmSync(_path.join(base, oldest.id), { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  }

  sites.set(site.id, site);
  persist(site);
  return { ok: true, site: { id: site.id, name: site.name, description: site.description, fileCount: Object.keys(site.files).length } };
}

function deleteSite(id) {
  const ok = sites.delete(id);
  if (ok) {
    const fs = getFs();
    const base = getSitesDir();
    if (fs && base) {
      try { fs.rmSync(_path.join(base, id), { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  return ok;
}

/**
 * Resolve a site file for serving. Returns { content, contentType } or null.
 */
function readSiteFile(siteId, relPath) {
  const site = sites.get(siteId);
  if (!site) return null;
  const cleanRel = String(relPath || '').replace(/^\/+/, '');
  if (cleanRel === '' || cleanRel === '/') {
    return site.files['index.html'] !== undefined
      ? { content: site.files['index.html'], contentType: 'text/html; charset=utf-8' }
      : null;
  }
  if (cleanRel.includes('..')) return null;
  const content = site.files[cleanRel];
  if (content === undefined) return null;
  const ext = _path ? _path.extname(cleanRel).toLowerCase() : cleanRel.slice(cleanRel.lastIndexOf('.')).toLowerCase();
  const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
  };
  return { content, contentType: MIME[ext] || 'application/octet-stream' };
}

module.exports = {
  MAX_SITES,
  MAX_FILES_PER_SITE,
  MAX_FILE_BYTES,
  listSites,
  getSite,
  saveSite,
  deleteSite,
  readSiteFile,
};
