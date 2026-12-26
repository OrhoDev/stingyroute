<p align="center">
  <img src="assets/logo.svg" width="64" height="64" alt="StingyRoute coin logo" />
</p>

<h1 align="center">StingyRoute</h1>

<p align="center">
  Local spend control and prompt-cache debugging for coding agents, and for computer-use and browser agents.<br />
  Bring your own API keys.
</p>

<p align="center">
  <b>Node.js 20+</b> &nbsp;·&nbsp; <b>0 npm dependencies</b> &nbsp;·&nbsp; <b>MIT</b>
</p>

StingyRoute is a local proxy between your coding agent and the model providers you already pay for. It trims bulky tool output, caps daily paid spend, stops looping agents, and shows where your tokens go on a local dashboard. It runs on your machine, binds to `127.0.0.1` by default, and has no telemetry.

## Quick start

If a provider key is already in your environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY` or `GEMINI_API_KEY`), there is nothing to configure. Once StingyRoute is published to npm:

```bash
npx stingyroute claude    # start the proxy if needed and run Claude Code through it
npx stingyroute start     # or just run the proxy and dashboard
```

It is not on npm yet, so for now clone it and run it with Node:

```bash
git clone https://github.com/OrhoDev/stingyroute.git
cd stingyroute
node ./bin/stingyroute.js claude [args...]   # or: codex [args...]
node ./bin/stingyroute.js start              # proxy and dashboard only
```

Once this repository is public, `npx github:OrhoDev/stingyroute claude` does the same in one line.

With no `providers.json`, StingyRoute builds its config in memory from the keys it finds. It refers to them by variable name, never prints them, and keeps the default daily paid budget of `$0.50`. Claude Code's model names need an Anthropic or OpenRouter key, and Codex's need an OpenAI or OpenRouter key. Run `init` to save a config, add other providers or pick a routing mode, or if you have no key in your environment:

```bash
node ./bin/stingyroute.js init     # paste the provider keys you have, leave the rest blank
```

The proxy and dashboard run on `http://127.0.0.1:8787`. There is nothing to install. `node ./bin/stingyroute.js receipt` prints a short spend summary from the running proxy.

For other clients, use the settings `init` prints (your provider keys stay in StingyRoute, and clients send the generated `PROXY_API_KEY`), or print a runtime's config with `node ./bin/stingyroute.js setup <runtime>`: `opencode`, `opencode-v1`, `gemini-cli`, `cline`, `openclaw`, `openhands`, `goose`, `pi`, `aider`, `freefall` or `browser-use`. Setting this up with a coding agent? Point it at [`docs/install.txt`](docs/install.txt).

**Port 8787 taken?** Headroom's proxy defaults to it too. Run `node ./bin/stingyroute.js doctor` to see what is on the port, then start with `--port 8788` or set `PORT`. StingyRoute never stops another process.

## Two kinds of agent

- **Coding agents:** Claude Code, Codex CLI, Gemini CLI, OpenCode, Cline and others.
- **Computer-use and browser agents:** the Freefall planner, browser-use, Playwright MCP through its host agent, Claude Computer Use and browser use, and the OpenAI Responses `computer` tool.

Not supported: ChatGPT Skydive (live video inside the ChatGPT app) and WebSocket live modes. [Details and limits](docs/docs.html#computer-use).

## What it does

- **Local spend control.** Daily paid budget caps per agent and profile, loop and compaction-livelock breakers, and free-first, free-only or paid-only routing. [Profiles and budgets](docs/docs.html#profiles-budgets).
- **Cache debugging.** The dashboard shows what every turn pays for its fixed prefix. For subscription passthrough it also lists prompt cache misses with a likely reason (not yet for API-key traffic). [Dashboard views](docs/docs.html#dashboard-views).
- **Claude Code auto-mode safety.** Requests carrying `safeguards` or `fallback_check` go to Anthropic byte for byte.
- **Computer-use visibility.** Screenshot, repeat and snapshot-size counts, estimated image tokens and their share of input cost, and warnings for oversized, Retina or resized screenshots. Read-only.
- **Computer-use optimization (opt-in).** Unchanged-screenshot dedup, pruning of old screenshots once the cache is cold, DOM and accessibility-tree filtering with the raw text recoverable through `read_blob`, and an identical-frame loop breaker. All off until you turn them on. [Settings](REFERENCE.md).
- **OpenAI Responses computer use.** `computer` tool requests and `previous_response_id` chains go untranslated to an OpenAI provider on `api.openai.com`. On any provider in `providers.json`, `nativeResponses: true` does the same for another host that serves the Responses API, `"always"` also forwards ordinary Responses requests, and `false` turns native forwarding off. [Which one to use](docs/docs.html#native-responses).
- **Smaller requests.** Tool output trimming, a split Anthropic system cache breakpoint on API traffic, and optional [cross-output line dedup](REFERENCE.md#cross-output-line-dedup-settingslinededup-srcline-dedupjs) (`settings.lineDedup`, off by default).
- **Diagnostics.** The dashboard estimates cost per tool call and per MCP tool schema, shows exact thinking tokens where the provider reports them, and flags sessions that rewrite their cache after a long pause. [Details](REFERENCE.md#cache-lifetime-advice-srcttl-advisorjs).
- **Optional extras, off by default.** [Filter build and test output as it arrives](REFERENCE.md#arrival-filters-srcarrival-filtersjs), [keep the Anthropic cache warm](docs/docs.html#keep-warm), or [move side lanes to cheaper models](REFERENCE.md#side-lane-offload-for-api-key-traffic-settingsauxoffload-srcaux-offloadjs).

Works with Claude Code, Codex CLI, Gemini CLI, OpenCode, Cline, OpenClaw, OpenHands, Goose, Pi, Aider and other Anthropic, OpenAI or Gemini compatible clients. Providers include Anthropic, OpenAI, OpenRouter, Gemini, DeepSeek, Groq, Vaaya and local Ollama.

## How we measure savings

`npm run bench` replays 66 synthetic agent turns through a real proxy on loopback, with fake upstreams. No keys and no paid calls. It prices input tokens at list rates with a simulated prompt cache.

| Replay | Uncached input tok | Cache read tok | Cache write tok | Input cost |
| --- | ---: | ---: | ---: | ---: |
| Client direct, no proxy | 50,160 | 182,010 | 58,537 | $0.2454 |
| StingyRoute, split caching and line dedup off | 2,500 | 212,138 | 76,073 | $0.1969 |
| StingyRoute, default settings (line dedup off) | | | | $0.1744 |
| StingyRoute, split caching and line dedup on | 2,500 | 198,754 | 52,518 | $0.1423 |

The often quoted figure, **27.7% lower input cost**, is the last row against the second: a **fixture replay of input cost, not a live bill**. Line dedup is off by default, so do not expect that figure without turning it on. Much of the gap to "client direct" comes from the API-key fixture that sends no cache markers of its own; a client that already manages its cache well has less to gain. The corpus contains no model replies, so output and thinking tokens are not measured, and real sessions will vary.

- **Prices** are list prices per model, with cache reads and writes priced separately. The Claude fixtures use `claude-sonnet-5-6` and the OpenAI-format ones `gpt-6.1-terra`, with 5m, 1h and 30m cache writes at each provider's rate.
- **Net of overhead.** The bench subtracts `read_blob` retrieval tokens and keep-warm ping cost from savings. This corpus triggers neither; the Phase 3 filter sessions below do fetch blobs.
- **Your own usage.** `npm run bench -- --trace <file>` prices recorded provider usage and compares it with the billed amounts in the trace.
- **Live A/B runs:** none published yet.
- **Dashboard and `stats` dollar figures are estimates, not an invoice.** Net savings subtract keep-warm pings and arriving `read_blob` results. The Shadow Bill uses each model's list price. A model with no known price uses the placeholder `SHADOW_BILL_INPUT_PER_1M` / `SHADOW_BILL_OUTPUT_PER_1M` (defaults `$0.50` input and `$2.00` output per 1M tokens), which is not any model's list price. Set both to other values and they apply to every model.

The bench also replays newer features one at a time, on 33 further fixtures that are not in the table above. These are small, synthetic sessions built to exercise each feature, so read them as a check that it works, not as a forecast:

| Feature, off by default | Input cost off | Input cost on | Net |
| --- | ---: | ---: | ---: |
| 1h cache TTL for lanes that keep pausing 5 to 60 minutes (`STINGYROUTE_TTL_APPLY=1`) | $0.3309 | $0.2589 | 21.8% lower |
| Filters for arriving build, test and record output (`STINGYROUTE_ARRIVAL_FILTERS=1`) | $0.2527 | $0.2408 | 4.7% lower |

The filter row already pays for two sessions that fetch the raw output back. Those two sessions cost more with the filter than without it. Filters add nothing where the regular trimmer already shortens the output.

An earlier "46% fewer tokens, 48% lower cost" figure came from one 6-task run on one cheap model. It is retired.

## Compatibility and safety

- **Auto mode.** On requests carrying `safeguards` or `fallback_check`, `anthropic-beta`, the body, `safeguard_results`, tool_use IDs, error bodies and SSE pings pass through unchanged. They are never trimmed, deduplicated, offloaded or sent to another provider, so auto-mode sessions get no trimming savings. With API keys this needs an Anthropic provider on `api.anthropic.com` and a `claude-` model; otherwise StingyRoute refuses the request. The bench checks these fixtures byte for byte.
- **No command rewriting.** The hooks never rewrite Bash commands. They can shorten tool output and deny loops.
- **Caching.** Where a request uses provider prompt caching, StingyRoute does not rewrite what was already sent. On routes without caching, including most free tiers, it can shorten older tool output, trim tool lists and drop thinking to fit provider limits.
- **Per-client stops.** Budget and loop stops answer in the shape the client treats as final: `429` with `x-should-retry: false` for Claude Code and OpenCode, `limit: 0` for Gemini CLI, `402` for Cline, OpenClaw, OpenHands, Freefall and browser-use. Never `529`.
- **Origin checks.** Browser `Origin` values other than localhost / `127.0.0.1` / `[::1]` get HTTP 403 on all routes. In tunnel mode, a browser Origin whose host matches the configured tunnel host (`config.runtime.tunnelHost`) is also allowed.
- **Free suffixes.** An invented `:free` suffix is free only when the provider sets `allowArbitraryFreeSuffix: true`.

## Advanced: local subscription passthrough

Optional, off by default, loopback only. StingyRoute can sit in front of your own Claude Code or Codex CLI and forward your own login unchanged to Anthropic or OpenAI. Requests keep their native format; tool output is trimmed (set `passthroughCompression` to `off` to stop that).

```bash
node ./bin/stingyroute.js setup claude-sub   # or: setup codex-sub
node ./bin/stingyroute.js start
```

The login token is never logged or written to disk. It is held in memory between turns only if you switch on subscription keep-warm. Do not set `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` in that shell, since either one replaces your subscription login.

## Terms

You are responsible for complying with your providers' terms. StingyRoute does not share, pool or resell accounts. Anthropic's [gateway docs](https://code.claude.com/docs/en/llm-gateway) describe pointing `ANTHROPIC_BASE_URL` at a gateway, including while your claude.ai login stays the active credential. Anthropic's [Usage Policy](https://www.anthropic.com/legal/aup) (effective December 8, 2026) prohibits services that route requests through consumer subscriptions, and the [Claude Code docs](https://code.claude.com/docs/en/legal-and-compliance) say developers may not collect, store, or intermediate claude.ai credentials. Read them before turning subscription passthrough on. If in doubt, use API keys.

## Docs

- Overview: [`docs/index.html`](docs/index.html)
- Full docs: [`docs/docs.html`](docs/docs.html)
- Agent install guide: [`docs/install.txt`](docs/install.txt)
- Architecture and provider reference: [`REFERENCE.md`](REFERENCE.md)

## License

MIT. See [LICENSE](LICENSE).
