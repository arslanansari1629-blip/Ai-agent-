# 🌀 Arsvibe — Advanced AI Agent

A full-stack **advanced AI agent** that talks to **any OpenAI-compatible API** —
preconfigured for **`https://bansos.gratis/v1`**. Paste your API key in
Settings, test the connection, pick a model, and chat with a streaming agent
that can use tools.

![Arsvibe](https://img.shields.io/badge/Arsvibe-AI%20Agent-6c5ce7)

## Features

### 🔑 Configuration & connection
- **Paste your API key** in the Settings modal — stored only in your browser (localStorage), never on the server.
- **Test Connection** — verifies reachability, authentication and latency against the provider, then loads the **model list**.
- **Model picker** — searchable dropdown populated from the API, plus manual model entry.
- Default base URL is `https://bansos.gratis/v1`; point it at any other OpenAI-compatible endpoint.

### 💬 Chat
- **Streaming** responses (SSE) with live token-by-token rendering.
- **Full Markdown** rendering: headings, lists, tables, blockquotes, inline code, links.
- **Syntax highlighting** for 14+ languages (JavaScript, TypeScript, Python, Go, Rust, Java, C++, SQL, JSON, YAML, Bash, Markdown, C#, PHP, Diff) with copy buttons on every code block.
- **Stop** generation mid-stream, **regenerate** the last answer, **copy** messages, **export** a conversation as `.md`.
- **Conversation management** — multiple chats in the sidebar, rename (double-click), delete, all stored locally.

### 🤖 Agent capabilities
- **Agent tool loop** — the model can call local tools via OpenAI function-calling, with tool calls shown live in the chat:
  - **`calculator`** — exact math evaluation (arithmetic, functions like `sqrt/sin/log`, constants `pi/e`)
  - **`get_current_datetime`** — current date/time, timezone, Unix timestamp
  - **`memory`** — a per-conversation scratchpad (save/get/delete notes that persist across turns)
- **Agent presets** — General Assistant, Code Expert, Creative Writer, Research Analyst, Math Solver, Explain Simply — each injects a tuned system prompt.
- **Generation controls** — temperature, max tokens, default system prompt, tools toggle.
- **Token usage** shown per assistant message when the provider reports it.

### 🎨 UI
- Modern dark/light themes, responsive layout (desktop + mobile), toasts, keyboard shortcuts
  (`Ctrl/⌘+K` settings, `Ctrl/⌘+/` focus composer, `Enter` send, `Shift+Enter` newline).

## Architecture

```
Arsvibe/
├── server/              # Express backend (local dev)
│   ├── index.js         #   API routes + static frontend serving
│   ├── llm.js           #   OpenAI-compatible client (models, test, streaming)
│   ├── agent.js         #   Agent loop (streaming + tool execution)
│   └── tools.js         #   Local tools: calculator, datetime, memory
├── worker.mjs           # Cloudflare Workers entry (same API, same backend modules)
├── wrangler.toml        # Cloudflare Workers config (static assets from public/)
├── public/              # Frontend (vanilla JS, zero build step)
│   ├── index.html
│   ├── css/style.css
│   ├── js/              #   store, api (SSE), markdown, settings, chat, app
│   └── vendor/          #   marked + prismjs (vendored via postinstall)
└── scripts/
    ├── vendor.js        #   copies browser bundles from node_modules
    ├── mock-llm.js      #   mock OpenAI-compatible server (local testing)
    ├── e2e-test.js      #   end-to-end test against the mock (Express)
    └── worker-test.js   #   end-to-end test of the Workers entry (local)
```

The backend modules (`server/llm.js`, `server/agent.js`, `server/tools.js`) are
platform-agnostic — they only use `fetch`, `AbortSignal` and `TextDecoder` — so
the exact same agent logic runs on the Express server and on Cloudflare Workers.

The **backend is a credential-safe proxy**: the browser sends your API key per
request via headers, and the server forwards them to your provider. The server
never stores or logs the key.

## Quick start

```bash
cd Arsvibe
npm install
npm start
```

Then open **http://localhost:3000**, open **Settings**, paste your API key
(for `https://bansos.gratis/v1`), click **Test Connection**, and start chatting.

> The server binds to `0.0.0.0` on port `3000` (override with `PORT=8080 npm start`).

## Deploying to Cloudflare

Arsvibe ships with a **Cloudflare Workers** entry (`worker.mjs`) that serves the
frontend as static assets and runs the same backend API — no build step, no
containers.

```bash
# Option A — deploy from the repository root (uses the root wrangler.toml)
cd <repo-root>
npx wrangler deploy

# Option B — deploy from inside the Arsvibe directory
cd Arsvibe
npm install          # postinstall vendors marked + prismjs into public/vendor
npx wrangler deploy
```

The first run prompts you to log in with your Cloudflare account (or use
`CLOUDFLARE_API_TOKEN`). After the deployment finishes, open the printed
`*.workers.dev` URL. Then open **Settings** in the app, paste your API key for
`https://bansos.gratis/v1`, click **Test Connection**, and start chatting.

- Static frontend: `index.html`, `css/`, `js/`, `vendor/` are served from `public/` with SPA fallback.
- API routes: `/api/health`, `/api/test`, `/api/models`, `/api/chat` (SSE), `/api/agent/run`.
- The Workers entry reuses the exact same backend modules as the Express server.

## Running the tests

The sandbox/network may not reach `bansos.gratis` directly. For a full local
verification of the streaming and tool-calling pipeline, a mock OpenAI-compatible
server is included:

```bash
npm run test:e2e        # starts mock + app, runs all checks
npm run mock            # run the mock provider alone (port 9100)
```

## Environment variables (optional)

| Variable      | Default                     | Description                       |
|---------------|-----------------------------|-----------------------------------|
| `PORT`        | `3000`                     | Server port                       |
| `HOST`        | `0.0.0.0`                   | Bind address                      |
| `LLM_BASE_URL`| `https://bansos.gratis/v1` | Fallback base URL (used if no header) |
| `LLM_API_KEY` | —                           | Fallback API key (used if no header)  |

> Prefer the in-app Settings — environment fallbacks exist for headless setups.

## How the agent tool loop works

1. The chat request is streamed to the provider's `POST {base}/chat/completions` with `tools` enabled.
2. If the model requests a tool, the server **executes it locally** and emits `tool_call` / `tool_result` events to the browser.
3. The tool results are appended to the conversation and the request is re-issued — up to 6 rounds — until the model produces a final text answer.
4. Events (deltas, tool calls/results, usage) are streamed to the frontend over SSE.

## Notes

- The calculator is a sandboxed expression evaluator (no `eval`), supporting `+ - * / % ^`, parentheses, functions (`sqrt, sin, cos, tan, log, exp, round, floor, ceil, min, max, abs, ...`) and constants (`pi, e, tau`).
- Conversations, settings and the API key live in `localStorage`. Clear them anytime from **Settings → Data**.
