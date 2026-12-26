<p align="center">
  <img src="assets/logo.svg" width="64" height="64" alt="StingyRoute coin logo" />
</p>

<h1 align="center">StingyRoute</h1>

<p align="center">
  A local spend-control and cache-safe proxy for autonomous, computer-use, and coding agents.<br />
  Bring your own API keys.
</p>

<p align="center">
  <b>Node.js 20+</b> &nbsp;·&nbsp; <b>0 npm dependencies</b> &nbsp;·&nbsp; <b>MIT</b>
</p>

Setting this up with an AI agent or LLM? Point it at [docs/llms.txt](docs/llms.txt) for the full overview or [docs/install.txt](docs/install.txt) for copy-paste setup.

## What is StingyRoute?

StingyRoute is a local proxy that sits between your AI agents and the model providers you already use. It works with autonomous browser and desktop agents (Freefall, browser-use, Playwright MCP, OpenClaw, OpenHands, Claude Computer Use, OpenAI Responses `computer`) as well as coding agents (Claude Code, Codex CLI, Gemini CLI, OpenCode, Cline, Goose, Pi, Aider).

It runs on `127.0.0.1:8787` on your machine, has zero npm dependencies, and sends no telemetry.

## Why StingyRoute?

API-based agents fail in quiet, expensive ways. A browser agent gets stuck clicking the same screen twenty times in a row, a noisy build log inflates every following turn, or an aggressive compressor rewrites earlier messages and silently busts your prompt cache.

StingyRoute handles that locally without getting in the way of your agent. It routes cheap turns to free tiers first if you want, caps daily paid spend per agent, stops stuck loops with the exact non-retryable error your client understands, and shows where your tokens, screenshots, and tool calls actually went on a local dashboard.

## Quick start

If a provider key is already in your environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY` or `GEMINI_API_KEY`), there is nothing to configure:

```bash
git clone https://github.com/OrhoDev/stingyroute.git
cd stingyroute
node ./bin/stingyroute.js claude    # start the proxy if needed and run Claude Code through it
node ./bin/stingyroute.js start     # or just run the proxy and dashboard
```

You can also run it in one line without cloning:

```bash
npx github:OrhoDev/stingyroute claude
```

With no `providers.json`, StingyRoute builds its config in memory from your environment keys, never prints them, and starts with a `$0.50` daily paid budget. Run `node ./bin/stingyroute.js init` to save a config, add providers, or switch between `free-first`, `free-only`, and `paid-only` routing.

For other agents, print the exact config with `node ./bin/stingyroute.js setup <runtime>`: `freefall`, `browser-use`, `opencode`, `opencode-v1`, `gemini-cli`, `cline`, `openclaw`, `openhands`, `goose`, `pi`, or `aider`.

Run `node ./bin/stingyroute.js receipt` anytime for a quick spend summary from the running proxy:

```text
All time
  Paid spend                                           $1.00
  Shadow bill (list price)                             $6.45
  Cache hit rate                                       80.8%
  Requests                                               727
  Loops blocked (all time)                                32
```

**Port 8787 taken?** Run `node ./bin/stingyroute.js doctor` to check, then start with `--port 8788` or set `PORT`.

## What it covers

- **Spend control and loop stops.** Daily paid caps per agent and profile, free-first waterfalls with automatic failover, and loop breakers for repeated tool calls, compaction livelocks, and identical computer-use screens.
- **Computer-use visibility.** Tracks screenshot counts, repeats, estimated image tokens, snapshot sizes, and warns on oversized, Retina, or mid-session resized screenshots without modifying them.
- **Cache-safe by default.** Never rewrites already-cached prompt prefixes. Optional optimizations (arrival filters for noisy logs, line dedup, screenshot pruning, and DOM/accessibility-tree filtering with raw text recoverable via `read_blob`) stay off until you enable them.
- **Providers.** Works with Anthropic, OpenAI, OpenRouter, Gemini, DeepSeek, Groq, Vaaya, and local Ollama. Not supported: ChatGPT Skydive and WebSocket live modes.

Full settings, endpoints, and dashboard details live in [docs/docs.html](docs/docs.html) and [REFERENCE.md](REFERENCE.md).

## How we measure savings

`npm run bench` replays 66 synthetic agent turns through a real loopback proxy with fake upstreams. No keys and no paid calls. It prices input tokens at list rates with a simulated prompt cache.

| Replay | Uncached input tok | Cache read tok | Cache write tok | Input cost |
| --- | ---: | ---: | ---: | ---: |
| Client direct, no proxy | 50,160 | 182,010 | 58,537 | $0.2454 |
| StingyRoute, split caching and line dedup off | 2,500 | 212,138 | 76,073 | $0.1969 |
| StingyRoute, default settings (line dedup off) | | | | $0.1744 |
| StingyRoute, split caching and line dedup on | 2,500 | 198,754 | 52,518 | $0.1423 |

The **27.7% lower input cost** figure compares the last row against the second: a **fixture replay of input cost, not a live bill**. Line dedup is off by default, and real sessions vary. Run `npm run bench -- --trace <file>` to price your own recorded usage.

Dashboard and `receipt` dollar figures are estimates, not an invoice. Models without a known price use `SHADOW_BILL_INPUT_PER_1M` / `SHADOW_BILL_OUTPUT_PER_1M` (defaults `$0.50` input and `$2.00` output per 1M tokens). An earlier "46% fewer tokens, 48% lower cost" figure is retired.

## Compatibility and safety

- **Auto mode and native passthrough.** Claude Code auto-mode checks (`safeguards`) and OpenAI Responses `computer` / `previous_response_id` chains pass through unchanged. Hooks never rewrite Bash commands.
- **Per-client stop shapes.** Budget and loop stops answer with the error each client treats as final (`429` with `x-should-retry: false` for Claude Code and OpenCode, `limit: 0` for Gemini CLI, `402` for Cline, OpenClaw, OpenHands, Freefall, and browser-use).
- **Local security.** Browser `Origin` values other than `localhost`, `127.0.0.1`, or `[::1]` get HTTP `403` on all routes (plus the configured `tunnelHost` when tunnel mode is enabled). An invented `:free` suffix is free only when the provider sets `allowArbitraryFreeSuffix: true`.

## Advanced: local subscription passthrough

Optional, off by default, loopback only. StingyRoute can sit in front of your own local Claude Code or Codex CLI and forward your login unchanged to Anthropic or OpenAI while tracking cache reads and pacing:

```bash
node ./bin/stingyroute.js setup claude-sub   # or: setup codex-sub
node ./bin/stingyroute.js start
```

Your login token is never logged or written to disk.

## Terms

You are responsible for complying with your providers' terms. StingyRoute does not share, pool or resell accounts. Anthropic's [Usage Policy](https://www.anthropic.com/legal/aup) and [Claude Code compliance docs](https://code.claude.com/docs/en/legal-and-compliance) restrict routing consumer subscriptions through third-party services; read them before turning subscription passthrough on. If in doubt, use API keys.

## Docs

- Agent / LLM overview: [docs/llms.txt](docs/llms.txt)
- Agent install guide: [docs/install.txt](docs/install.txt)
- Landing page: [docs/index.html](docs/index.html)
- Full documentation: [docs/docs.html](docs/docs.html)
- Architecture and provider reference: [REFERENCE.md](REFERENCE.md)

## License

MIT. See [LICENSE](LICENSE).
