---
name: stingyroute
description: Install, configure, troubleshoot, or use StingyRoute, a local cost-saving LLM proxy. Use when the user wants to cut LLM costs or use free tiers, route a coding agent (Claude Code, Codex CLI, Cursor / Grok Build, OpenBot, Cline, OpenCode, Aider) through StingyRoute, connect its hooks or stdio MCP server to subscription tools, or debug a StingyRoute setup.
---

# StingyRoute

StingyRoute is a zero-dependency local proxy between a coding agent and LLM providers. It keeps prompt prefixes cache-stable, slims bulky tool output, and breaks identical tool-call loops. It runs on `http://127.0.0.1:8787` by default. Full reference: `docs/docs.html` or https://orhodev.github.io/stingyroute/install.txt

## 1. Preflight

```bash
node --version                              # must be 20 or newer
command -v stingyroute                      # optional global install
curl -s http://127.0.0.1:8787/health        # proxy already running?
ls ~/.stingyroute/providers.json            # already configured?
```

- If `/health` answers, the proxy is running. Skip install and start.
- If `~/.stingyroute/providers.json` exists, do not rerun `init` without asking, because it offers to overwrite the config.
- On Windows the folder is `%USERPROFILE%\.stingyroute\`. `STINGYROUTE_HOME` overrides it.

## 2. Install and configure

```bash
git clone https://github.com/OrhoDev/stingyroute.git
cd stingyroute
node ./bin/stingyroute.js init
node ./bin/stingyroute.js start
```

- `init` is interactive: it asks for provider API keys and a routing mode, then writes `~/.stingyroute/.env` and `~/.stingyroute/providers.json`. Have the user run it, or get their keys and mode first. Never invent keys.
- `start` runs in the foreground, so launch it in the background if you need to keep working. Other options: `--port 8787`, `--host 127.0.0.1`, `--local`.
- Cursor / Grok Build and OpenBot Cloud need `node ./bin/stingyroute.js start --tunnel` (see guardrails).

## 3. Client wiring

If `PROXY_API_KEY` is set in `~/.stingyroute/.env`, clients must send it; otherwise any placeholder works locally. Never echo the key into chat or logs.

### API-key proxy clients

- OpenAI-compatible clients, Cline, OpenCode, Aider: `OPENAI_BASE_URL=http://127.0.0.1:8787/v1`, `OPENAI_API_KEY=<PROXY_API_KEY>`.
- Claude Code (both variables are needed, otherwise it stays on OAuth login): `ANTHROPIC_BASE_URL=http://127.0.0.1:8787`, `ANTHROPIC_AUTH_TOKEN=<PROXY_API_KEY>`, `ANTHROPIC_MODEL=auto`.
- Codex CLI (`~/.codex/config.toml`), function tools only: set `model = "auto"`, `model_provider = "stingyroute"`, and a `[model_providers.stingyroute]` block with `base_url = "http://127.0.0.1:8787/v1"`, `wire_api = "responses"`, `env_key = "STINGYROUTE_API_KEY"`. Set `STINGYROUTE_API_KEY` to the `PROXY_API_KEY` value.
- Cursor / Grok Build: these editors reject localhost, so run `start --tunnel` and paste the printed public `.../v1` URL and key.
- OpenBot Desktop: `http://127.0.0.1:8787/v1`. OpenBot Cloud: needs `--tunnel`.

Send `auto` (free-first, then paid fallback), `free` (free providers only), or a real model name as the model.

### Subscription tools (hooks and MCP)

These tools keep their own login, so StingyRoute hooks into their tool calls or runs as an MCP server.

```bash
node ./bin/stingyroute.js hook --target <claude|copilot|cursor|codex|antigravity|gemini-cli> --print-config
node ./bin/stingyroute.js mcp --print-config
```

- The hook output starts with the target config file path and a note. Follow that path.
- Merge the printed snippet into the existing config. Keep the user's other hooks and MCP servers, and never overwrite the whole file.
- Use an absolute path to the binary for GUI apps such as Claude Desktop.
- Claude Desktop and OpenCode use MCP only. Codex, Antigravity, and Gemini CLI get loop-breaker hooks, best paired with MCP.

## 4. StingyRoute MCP tools

- `fetch_clean`: fetch a public http(s) page and return cleaned text, for bulky docs or web pages (`url`, optional `maxChars`).
- `review_local`: review a workspace file or git diff through the local proxy (`target`: `git-diff`, `git-staged`, or `file`; `path`, `question`, `model`).
- `read_blob`: read part of output that StingyRoute spilled to a blob. Pass the `blob:<id>` handle from the marker as `id`. Use `start_line`/`end_line` for a line range, `query` to search, `json_path` for one JSON value, or `offset`/`limit` for characters.
- `delegate_cheap`: run a side task with its input through the local proxy instead of spending the main model's tokens (`task`, `input`, `profile`).
- `read_image_cached`: describe a local image, reusing the image cache on a hit (`path`).

Tools that accept `allowPaid` keep paid providers off unless it is `true`. Leave it off unless the user agrees to paid usage.

## 5. Verification and guardrails

```bash
node ./bin/stingyroute.js doctor   # live 1-token ping of every enabled provider
node ./bin/stingyroute.js stats    # spend, cache, and free-tier summary
```


- Never print, log, or commit `~/.stingyroute/.env`, any provider key, or `PROXY_API_KEY`.
- Never start `--tunnel` without `PROXY_API_KEY`. StingyRoute refuses to start, and the tunnel URL is public.
- Ask the user before switching routing modes (`free-only`, `free-first`, `paid-only`) or editing `providers.json`.
- Merge into existing client configs, hooks, and MCP entries instead of overwriting them.
