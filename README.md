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

Starts the proxy if none is running and points that one CLI at it. After `setup claude-sub` or `setup codex-sub` the CLI keeps your subscription login; otherwise it talks to your API providers. A proxy already on the port is reused, so restart it after updating. `stingyroute claude` also sets `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` for that process only, so Claude Code labels its side requests. Details are in [the docs](docs/docs.html#wrappers).

Setting this up with a coding agent? Point it at [`docs/install.txt`](docs/install.txt) and it can do the install and client setup in one go.

## What it does

- Routes **free-first**, locks to **free-only**, or stays **paid-only** on the same paid model.
- Keeps prompt prefixes cache-stable and [boosts provider caching](docs/docs.html#cache-boosters), with a warning when one OpenAI `prompt_cache_key` passes 15 requests a minute.
- Trims bulky tool output [the same way on every turn](docs/docs.html#tool-trimming).
- Can [keep the Anthropic cache warm](docs/docs.html#keep-warm) while you are idle. Off by default.
- Can pin each session to one of [several API keys](REFERENCE.md#session-pinned-key-pools-apikeyenvs-srccredential-pooljs), and replace [repeated lines across tool outputs](REFERENCE.md#cross-output-line-dedup-settingslinededup-srcline-dedupjs) (off by default).
- Stops identical tool-call loops and spots [re-reading loops after context compaction](docs/docs.html#compaction-guard).
- Can move [titles, summaries and read-only explorer subagents](REFERENCE.md#side-lane-offload-for-api-key-traffic-settingsauxoffload-srcaux-offloadjs) to free or cheap models on API-key setups, one model per lane, leaving main turns alone. Off by default.
- Can [lower effort and output limits](REFERENCE.md#side-lane-effort-and-output-caps-settingslanecaps-srclane-capsjs) on those side lanes. Off by default.
- Caps daily paid spend per agent and per profile.
- Shows [net savings, plan pace, prefix tax and per-agent totals](docs/docs.html#dashboard-views) on a local dashboard. Your keys stay on your machine.

## Advanced routing profiles

`auto` and `free` cover most use. Waterfalls, daily budgets, and extra presets are described in [the docs](docs/docs.html#profiles-budgets).

## Works with

**Clients:** Claude Code, Claude Desktop, Cursor and Grok Build, Codex CLI, GitHub Copilot, Cline, OpenCode, Aider, OpenBot, and other OpenAI-compatible clients.
**Providers:** OpenRouter, DeepSeek, Groq, Anthropic, OpenAI, Gemini, Vaaya, and local Ollama or LM Studio.

## Agent runtimes

`stingyroute setup <runtime>` prints a config for `opencode`, `opencode-v1`, `gemini-cli`, `cline`, `openclaw`, `openhands`, `goose`, `pi` or `aider`. `stingyroute doctor` checks the ones it finds pointed at StingyRoute.

- **Sessions:** OpenCode, Goose and Pi session headers group requests and agent limits. Child lanes count toward their root session.
- **Stops:** Cline, OpenClaw and OpenHands get a 402, Gemini CLI a Google-shaped error with `limit: 0`, and others a 429 with `x-should-retry: false`.
- **Native Gemini API:** `/v1beta/models/{model}:generateContent`, `:streamGenerateContent` and `:countTokens`, also under `/p/<profile>`. It passes through to Gemini providers with no translation. Long tool output is trimmed (`settings.passthroughCompression`), and a failed provider fails over to the next Gemini one. There is no keep-warm: Google does not promise that repeat requests extend its cache. API key or gateway auth only.
- **Gemini CLI limits:** it names no session, so a conversation is recognized by its opening message, and agent limits and loop stops apply to it.
- **Scheduled wakes:** a new prompt from OpenClaw, Cline or OpenHands after `settings.runtimes.wakeIdleMinutes` (default 20, 0 turns it off) is labeled on the dashboard.

## Benchmark

On 23 December 2026, a paid A/B eval on `deepseek/deepseek-v4-flash` scored 6/6 with and without compression. With compression on, it was sent 46% fewer tokens and the cost was 48% lower.

## Security and billing notes

- Subscription passthrough is off until you turn it on, works on loopback only, and sends your login token only to Anthropic or ChatGPT. It is never logged or written to disk. It is held in memory between turns only if you switch on subscription keep-warm.
- Browser `Origin` values other than localhost / `127.0.0.1` / `[::1]` get HTTP 403 on all routes. In tunnel mode, a browser Origin whose host matches the configured tunnel host (`config.runtime.tunnelHost`) is also allowed.
- An invented `:free` suffix is free only when the provider sets `allowArbitraryFreeSuffix: true`.
- Dollar savings are estimates at API list price, not an invoice. Unknown models and `stingyroute stats` use the Shadow Bill baseline `SHADOW_BILL_INPUT_PER_1M` / `SHADOW_BILL_OUTPUT_PER_1M` (defaults `$0.50` input and `$2.00` output per 1M tokens).

## Docs

- Website: https://orhodev.github.io/stingyroute/
- Full docs: https://orhodev.github.io/stingyroute/docs.html (local copy: [`docs/docs.html`](docs/docs.html))
- Agent install guide: [`docs/install.txt`](docs/install.txt)
- Architecture reference: [`REFERENCE.md`](REFERENCE.md)

## License

MIT. See [LICENSE](LICENSE).
