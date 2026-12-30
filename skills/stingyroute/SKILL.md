---
name: stingyroute
description: Install, configure, troubleshoot, or use StingyRoute, a safety net for coding agents (asks before risky changes, shows whether they were tested, undoes them) and a local proxy with budgets. Use when the user wants to undo what an agent changed, be asked before changes, connect a coding agent (Claude Code, Codex CLI, Gemini CLI, Cursor / Grok Build, OpenBot, Cline, OpenClaw, Goose, Pi, OpenCode, Aider) through StingyRoute with their own API keys, set daily budgets, find out why a prompt cache missed, connect its hooks or stdio MCP server, or debug a StingyRoute setup.
---

# StingyRoute

StingyRoute is a safety net for coding agents: a plugin for Claude Code and Codex, and a zero-dependency local proxy for other agents. `stingyroute now` shows what agents are doing, `stingyroute undo` puts a project back, `stingyroute explain on` makes Claude Code and Codex ask before changes, and `stingyroute explain agents on` does so for risky steps of agents that use the proxy. The proxy sits between an agent and the model providers the user already pays for. It trims bulky tool output without changing anything the provider has already cached, passes Claude Code auto-mode checks through untouched, and stops runaway agents per lane. It runs on `http://127.0.0.1:8787` by default. Full reference: `docs/docs.html` in the StingyRoute repository, or https://github.com/OrhoDev/stingyroute/blob/main/docs/docs.html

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

First ask which the user has, then:

- Claude subscription in Claude Code: `npx -y stingyroute setup claude`, then restart Claude Code. If this skill came from the stingyroute plugin, that is already done. No proxy, no `ANTHROPIC_BASE_URL`.
- Codex, also on a ChatGPT plan: `npx -y stingyroute setup --yes` adds a Codex plugin. The user starts `codex` as usual and trusts the hooks once with `/hooks`; never do that for them.
- API keys without starting the proxy by hand: `npx -y stingyroute background on`. Ask first, because it adds a startup item and saves provider keys from the environment in `~/.stingyroute/.env`.
- API keys: section 2.

## 2. Install and configure with the user's API keys

```bash
git clone https://github.com/OrhoDev/stingyroute.git
cd stingyroute
node ./bin/stingyroute.js init
node ./bin/stingyroute.js start
```

- `init` is interactive: it asks for provider API keys and a routing mode, then writes `~/.stingyroute/.env` and `~/.stingyroute/providers.json`. Have the user run it in their own terminal, so keys never appear in the chat. Never invent keys.
- `start` runs in the foreground, so launch it in the background if you need to keep working. Other options: `--port 8787`, `--host 127.0.0.1`, `--local`.
- If another process already uses port 8787 (Headroom's proxy defaults to it too), use `--port 8788` or set `PORT`, and update the client URLs to match. Do not kill the other process.
- Cursor / Grok Build and OpenBot Cloud need `node ./bin/stingyroute.js start --tunnel` (see guardrails).

## 3. Client wiring

If `PROXY_API_KEY` is set in `~/.stingyroute/.env`, clients must send it; otherwise any placeholder works locally. Never echo the key into chat or logs.

### API-key proxy clients

Start here unless the user asks for something else. For Claude Code or Codex, `node ./bin/stingyroute.js claude [args...]` or `node ./bin/stingyroute.js codex [args...]` starts the proxy if needed and points that one CLI at it.

- OpenAI-compatible clients, Cline, OpenCode, Aider: `OPENAI_BASE_URL=http://127.0.0.1:8787/v1`, `OPENAI_API_KEY=<PROXY_API_KEY>`.
- Claude Code (both variables are needed, otherwise it stays on OAuth login): `ANTHROPIC_BASE_URL=http://127.0.0.1:8787`, `ANTHROPIC_AUTH_TOKEN=<PROXY_API_KEY>`, `ANTHROPIC_MODEL=auto`.
- Codex CLI (`~/.codex/config.toml`), function tools only: set `model = "auto"`, `model_provider = "stingyroute"`, and a `[model_providers.stingyroute]` block with `base_url = "http://127.0.0.1:8787/v1"`, `wire_api = "responses"`, `env_key = "STINGYROUTE_API_KEY"`. Set `STINGYROUTE_API_KEY` to the `PROXY_API_KEY` value.
- Gemini CLI: native `/v1beta` routes at `http://127.0.0.1:8787`. Print the config with `node ./bin/stingyroute.js setup gemini-cli` (also `cline`, `opencode`, `openclaw`, `openhands`, `goose`, `pi`, `aider`).
- Cursor / Grok Build: these editors reject localhost, so run `start --tunnel` and paste the printed public `.../v1` URL and key.
- OpenBot Desktop: `http://127.0.0.1:8787/v1`. OpenBot Cloud: needs `--tunnel`.

Send a real model name to keep the user's chosen model. The alternatives are `auto` (free-first, then paid fallback) and `free` (free providers only).

### Hooks and MCP

For tools that manage their own login, StingyRoute can hook into their tool calls or run as an MCP server. Hooks and MCP never read, store, or forward login tokens, and the hooks never rewrite Bash commands, so Claude Code auto mode does not pay for an extra classifier call per command.

```bash
node ./bin/stingyroute.js hook --target <claude|copilot|cursor|codex|antigravity|gemini-cli> --print-config
node ./bin/stingyroute.js mcp --print-config
```

- The hook output starts with the target config file path and a note. Follow that path.
- Merge the printed snippet into the existing config. Keep the user's other hooks and MCP servers, and never overwrite the whole file.
- Use an absolute path to the binary for GUI apps such as Claude Desktop.
- The Claude desktop app's Code tab uses the same plugin as Claude Code (`setup claude`). Its Chat and Cowork, and OpenCode, use MCP only. Codex, Antigravity, and Gemini CLI get loop-breaker hooks, best paired with MCP.

## 4. StingyRoute MCP tools

- `fetch_clean`: fetch a public http(s) page and return cleaned text, for bulky docs or web pages (`url`, optional `maxChars`).
- `review_local`: review a workspace file or git diff through the local proxy (`target`: `git-diff`, `git-staged`, or `file`; `path`, `question`, `model`).
- `read_blob`: read part of output that StingyRoute spilled to a blob. Pass the `blob:<id>` handle from the marker as `id`. Use `start_line`/`end_line` for a line range, `query` to search, `json_path` for one JSON value, or `offset`/`limit` for characters.
- `plan_usage`: show where the user's Claude Code plan went on this computer (`days`). Use it when they ask what used up their plan or limits.
- `delegate_cheap`: run a side task with its input through the local proxy instead of spending the main model's tokens (`task`, `input`, `profile`).
- `read_image_cached`: describe a local image, reusing the image cache on a hit (`path`).

Tools that accept `allowPaid` keep paid providers off unless it is `true`. Leave it off unless the user agrees to paid usage.

## 5. Advanced: local subscription passthrough

Optional and off by default. Use this only if the user explicitly asks for it.

```bash
node ./bin/stingyroute.js setup claude-sub   # or: setup codex-sub
```

This forwards the user's own local Claude Code or Codex login, unchanged, to Anthropic or OpenAI. It works on loopback only. Do not set `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` in that shell, since either one replaces the subscription login.

Provider terms apply to the user. Anthropic's Usage Policy (effective December 8, 2026) prohibits services that route requests through consumer subscriptions, and Anthropic's Claude Code docs say developers may not collect, store, or intermediate claude.ai credentials. Anthropic's gateway docs do describe pointing `ANTHROPIC_BASE_URL` at a gateway while the claude.ai login stays the active credential. Point the user to [Anthropic's Usage Policy](https://www.anthropic.com/legal/aup) and [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) before enabling it.

## 6. Verification and guardrails

```bash
node ./bin/stingyroute.js doctor   # port check and live 1-token ping of every enabled provider
node ./bin/stingyroute.js stats    # spend, cache, and free-tier summary
```

- Never print, log, or commit `~/.stingyroute/.env`, any provider key, or `PROXY_API_KEY`.
- Never start `--tunnel` without `PROXY_API_KEY`. StingyRoute refuses to start, and the tunnel URL is public.
- Ask the user before switching routing modes (`free-only`, `free-first`, `paid-only`) or editing `providers.json`.
- Merge into existing client configs, hooks, and MCP entries instead of overwriting them.
- Never disable or alter Claude Code `safeguards`, and never rewrite Bash commands in hooks.
- If you quote savings, use measured figures. In a deterministic fixture replay of 66 synthetic agent turns, split caching plus line dedup gave 27.7% lower input cost than the same replay with those two features off. Line dedup is off by default. This is a fixture replay of input cost at list prices, not a live provider bill. It does not measure output tokens, and real sessions will vary. Dollar figures on the dashboard are estimates at API list price, not an invoice.
