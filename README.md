<p align="center">
  <img src="assets/logo.svg" width="64" height="64" alt="StingyRoute coin logo" />
</p>

<h1 align="center">StingyRoute</h1>

<p align="center">
  A local proxy that sits between your coding agent and the model providers you already use, and spends less to get the same work done.
</p>

<p align="center">
  <b>Node.js 20+</b> &nbsp;·&nbsp; <b>0 npm dependencies</b> &nbsp;·&nbsp; <b>MIT</b>
</p>

## Quick start

Make Claude and GPT cheaper, on a flat-rate plan or per token.

```bash
git clone https://github.com/OrhoDev/stingyroute.git
cd stingyroute
```

Then pick one. The proxy and dashboard run on `http://127.0.0.1:8787`.

### 1. Claude Pro/Max (Claude Code)

```bash
node ./bin/stingyroute.js setup claude-sub
node ./bin/stingyroute.js start
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787   # in the Claude Code shell
```

Do not set `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`. Either one replaces your subscription login.

### 2. ChatGPT Plus/Pro (Codex CLI)

```bash
node ./bin/stingyroute.js setup codex-sub   # prints the ~/.codex/config.toml snippet
node ./bin/stingyroute.js start
```

Instead of editing config.toml you can run `node ./bin/stingyroute.js codex` (below).

### 3. API keys / OpenRouter (direct model passthrough)

```bash
node ./bin/stingyroute.js init
node ./bin/stingyroute.js start
```

Point your client at `http://127.0.0.1:8787/v1` and ask for a real model name such as `claude-sonnet-5-6`.

### One-command launch

```bash
node ./bin/stingyroute.js claude [args...]
node ./bin/stingyroute.js codex [args...]
```

Starts the proxy if none is running and launches the CLI pointed at it, changing the environment of that CLI only. `--port` and `--local` go before `claude` or `codex`; everything after is passed to the CLI. After `setup claude-sub` or `setup codex-sub`, the CLI keeps your subscription login. A proxy already on the port is reused, so restart it after updating StingyRoute.

Setting this up with a coding agent? Point it at [`docs/install.txt`](docs/install.txt) and it can do the install and client setup in one go.

## What it does

- Routes **free-first**, locks to **free-only**, or stays **paid-only** on the same paid model.
- Keeps prompt prefixes cache-stable and slims bulky tool output.
- Stops identical tool-call loops before they burn quota.
- Spots an agent re-reading the same file after each context compaction.
- Caps daily paid spend per agent and per profile.
- Shows spend, cache, and a request feed on a local dashboard. Your keys stay on your machine.

## Advanced routing profiles

`auto` and `free` cover most use. Waterfalls, daily budgets, and extra presets are described in [the docs](docs/docs.html#profiles-budgets).

## Works with

**Clients:** Claude Code, Claude Desktop, Cursor and Grok Build, Codex CLI, GitHub Copilot, Cline, OpenCode, Aider, OpenBot, and other OpenAI-compatible clients.
**Providers:** OpenRouter, DeepSeek, Groq, Anthropic, OpenAI, Gemini, Vaaya, and local Ollama or LM Studio.

## Benchmark

On 23 December 2026, a paid A/B eval on `deepseek/deepseek-v4-flash` scored 6/6 with and without compression. With compression on, it was sent 46% fewer tokens and the cost was 48% lower.

## Security and billing notes

- Subscription passthrough is off until you turn it on, works on loopback only, and sends your login token only to Anthropic or ChatGPT. It is never stored or logged.
- Browser `Origin` values other than localhost / `127.0.0.1` / `[::1]` get HTTP 403 on all routes. In tunnel mode, a browser Origin whose host matches the configured tunnel host (`config.runtime.tunnelHost`) is also allowed.
- An invented `:free` suffix is free only when the provider sets `allowArbitraryFreeSuffix: true`.
- The dashboard **Saved** figure uses the Shadow Bill baseline `SHADOW_BILL_INPUT_PER_1M` / `SHADOW_BILL_OUTPUT_PER_1M` (defaults `$0.50` input and `$2.00` output per 1M tokens).

## Docs

- Website: https://orhodev.github.io/stingyroute/
- Full docs: https://orhodev.github.io/stingyroute/docs.html (local copy: [`docs/docs.html`](docs/docs.html))
- Agent install guide: [`docs/install.txt`](docs/install.txt)
- Architecture reference: [`REFERENCE.md`](REFERENCE.md)

## License

MIT. See [LICENSE](LICENSE).
