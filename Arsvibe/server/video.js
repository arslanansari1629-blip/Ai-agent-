/**
 * Arsvibe — AI video generation client.
 *
 * Generates videos from a text prompt using a video-capable model on any
 * OpenAI-compatible provider (default: https://bansos.gratis/v1).
 *
 * The provider may expose video generation in several ways; this client
 * handles all of them, in order:
 *
 *   1. Sora-style jobs:  POST {base}/videos  → { id }
 *                        GET  {base}/videos/{id} → { status, url }
 *   2. Direct URL:       POST {base}/videos  → { url } / { video_url } / { data: { url } }
 *   3. Chat fallback:    POST {base}/chat/completions (video model)
 *                        → look for a video URL in the response text
 *
 * All requests use the same auth headers as the chat client (Bearer + x-api-key).
 */
'use strict';

const DEFAULT_BASE_URL = 'https://bansos.gratis/v1';
const REQUEST_TIMEOUT_MS = 180000; // 3 min — video gen is slow
const POLL_INTERVAL_MS = 3000;
const POLL_MAX_MS = 150000;

function normalizeBaseUrl(raw) {
  let base = String(raw || '').trim();
  if (!base) return DEFAULT_BASE_URL;
  return base.replace(/\/+$/, '');
}

function apiHeaders(apiKey) {
  const key = String(apiKey || '').trim();
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${key}`,
    'x-api-key': key,
  };
}

function describeHttpError(status, bodyText) {
  let detail = bodyText;
  try {
    const parsed = JSON.parse(bodyText);
    detail = parsed.error?.message || parsed.message || parsed.error || bodyText;
  } catch {
    detail = bodyText || '';
  }
  detail = String(detail).slice(0, 400);
  const map = {
    401: `Authentication failed (401). Check your API key. ${detail}`,
    403: `Access forbidden (403). Your key may not have video access. ${detail}`,
    404: `Video endpoint not found (404). This provider may not support video generation. ${detail}`,
    422: `Invalid request (422). Check the model and prompt. ${detail}`,
    429: `Rate limited (429). Wait and try again. ${detail}`,
  };
  if (map[status]) return map[status];
  if (status >= 500) return `Provider error (${status}). ${detail}`;
  return `Upstream error (${status}). ${detail}`;
}

/** Extract a video URL from a variety of response shapes. */
function findUrl(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const candidates = [
    obj.url, obj.video_url, obj.videoUrl, obj.video,
    obj.data?.url, obj.data?.video_url, obj.data?.videoUrl,
    obj.output?.url, obj.output?.video_url,
    obj.result?.url, obj.result?.video_url,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && /^https?:\/\//i.test(c)) return c;
  }
  return null;
}

/** Extract a job id from a variety of response shapes. */
function findJobId(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const candidates = [obj.id, obj.job_id, obj.jobId, obj.task_id, obj.taskId, obj.data?.id, obj.data?.job_id];
  for (const c of candidates) {
    if (typeof c === 'string' && c) return c;
  }
  return null;
}

/** Poll a Sora-style job until it completes or times out. */
async function pollJob({ base, apiKey, jobId, signal }) {
  const start = Date.now();
  while (Date.now() - start < POLL_MAX_MS) {
    if (signal?.aborted) throw new Error('aborted');
    const res = await fetch(`${base}/videos/${encodeURIComponent(jobId)}`, {
      method: 'GET',
      headers: apiHeaders(apiKey),
      signal: AbortSignal.timeout(20000),
    });
    if (res.status === 404) {
      throw new Error(`Video job ${jobId} not found (404).`);
    }
    if (!res.ok) {
      const text = await res.text();
      throw new Error(describeHttpError(res.status, text));
    }
    const data = await res.json();
    const url = findUrl(data);
    if (url) return { url, raw: data };

    const status = String(data.status || data.state || data.data?.status || '').toLowerCase();
    if (['succeeded', 'success', 'completed', 'done', 'ready'].includes(status)) {
      // Completed but no URL in the expected spots — try harder.
      const deep = findUrl(data.data) || findUrl(data.output);
      if (deep) return { url: deep, raw: data };
      throw new Error('Video job completed but no video URL was returned.');
    }
    if (['failed', 'error', 'canceled', 'cancelled'].includes(status)) {
      throw new Error(`Video generation failed: ${data.error?.message || data.message || status}`);
    }
    // Still processing — wait and retry.
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  throw new Error(`Video generation timed out after ${POLL_MAX_MS / 1000}s.`);
}

/**
 * Try the Sora-style /videos endpoint.
 * Returns { url, via } or throws.
 */
async function tryVideosEndpoint({ base, apiKey, model, prompt, duration, size, signal }) {
  const payload = { model, prompt };
  if (duration) payload.duration = duration;
  if (size) payload.size = size;

  const res = await fetch(`${base}/videos`, {
    method: 'POST',
    headers: apiHeaders(apiKey),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (res.status === 404) {
    throw new Error('not-found'); // signal caller to try the next strategy
  }
  if (!res.ok) {
    const text = await res.text();
    throw new Error(describeHttpError(res.status, text));
  }

  const data = await res.json();
  const directUrl = findUrl(data);
  if (directUrl) return { url: directUrl, via: 'videos-direct' };

  const jobId = findJobId(data);
  if (jobId) {
    const polled = await pollJob({ base, apiKey, jobId, signal });
    return { url: polled.url, via: 'videos-poll' };
  }
  throw new Error('Video endpoint returned no job id or URL.');
}

/**
 * Fallback: ask the model via chat completions and look for a video URL
 * in its response. Some aggregators route video generation through chat.
 */
async function tryChatFallback({ base, apiKey, model, prompt, signal }) {
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: apiHeaders(apiKey),
    body: JSON.stringify({
      model,
      messages: [
        {
          role: 'user',
          content: `Generate a video from this prompt and reply with ONLY the direct video URL (mp4), no other text: "${prompt}"`,
        },
      ],
      max_tokens: 500,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(describeHttpError(res.status, text));
  }
  const data = await res.json();
  const content = data.choices?.[0]?.message?.content || '';
  const match = content.match(/https?:\/\/[^\s"'<>]+\.(?:mp4|webm|mov)(?:\?[^\s"'<>]*)?/i);
  if (match) return { url: match[0], via: 'chat' };
  throw new Error('Chat fallback did not return a video URL.');
}

/**
 * Generate a video. Returns { ok, url, via } on success or
 * { ok: false, error } on failure.
 */
async function generateVideo({ baseUrl, apiKey, model, prompt, duration, size, signal }) {
  const base = normalizeBaseUrl(baseUrl);
  if (!apiKey) return { ok: false, error: 'Missing API key.' };
  if (!model) return { ok: false, error: 'Missing model.' };
  if (!prompt || !String(prompt).trim()) return { ok: false, error: 'Missing prompt.' };

  const errors = [];
  try {
    const via = await tryVideosEndpoint({ base, apiKey, model, prompt, duration, size, signal });
    if (via && via.url) return { ok: true, url: via.url, via: via.via };
  } catch (err) {
    errors.push(`videos: ${err.message}`);
    if (err.message === 'not-found') {
      // Provider has no /videos endpoint — go straight to chat fallback.
    }
  }
  try {
    const via = await tryChatFallback({ base, apiKey, model, prompt, signal });
    if (via && via.url) return { ok: true, url: via.url, via: via.via };
  } catch (err) {
    errors.push(`chat: ${err.message}`);
  }
  return { ok: false, error: errors.join(' | ') };
}

module.exports = {
  DEFAULT_BASE_URL,
  normalizeBaseUrl,
  generateVideo,
};
