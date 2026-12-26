<p align="center">
  <img src="assets/logo.svg" width="64" height="64" alt="StingyRoute coin logo" />
</p>

<h1 align="center">StingyRoute</h1>

<p align="center">
  Local spend control, prompt-cache debugging, auto-mode safety, and computer-use optimization for coding agents.<br />
  Bring your own API keys.
</p>

<p align="center">
  <b>Node.js 20+</b> &nbsp;·&nbsp; <b>0 npm dependencies</b> &nbsp;·&nbsp; <b>MIT</b>
</p>

StingyRoute is a local proxy between your coding agent and the model providers you already pay for. It trims bulky tool output, caps daily paid spend, stops looping agents, and shows where your tokens go on a local dashboard. It runs on your machine, binds to `127.0.0.1` by default, and has no telemetry.

## Quick start

```bash
git clone https://github.com/OrhoDev/stingyroute.git
cd stingyroute
node ./bin/stingyroute.js init     # paste the provider keys you have, leave the rest blank
node ./bin/stingyroute.js start
```

The proxy and dashboard run on `http://127.0.0.1:8787`. There is nothing to install: clone it and run it with Node. StingyRoute is not on npm. Once this repository is public, `npx github:OrhoDev/stingyroute init` does the same in one line.

For Claude Code or Codex with API keys, one command starts the proxy if needed and points that one CLI at it:

```bash
node ./bin/stingyroute.js claude [args...]
node ./bin/stingyroute.js codex [args...]
```

For other clients, use the settings `init` prints (your provider keys stay in StingyRoute, and clients send the generated `PROXY_API_KEY`), or print a runtime's config with `node ./bin/stingyroute.js setup <runtime>`: `opencode`, `opencode-v1`, `gemini-cli`, `cline`, `openclaw`, `openhands`, `goose`, `pi` or `aider`. Setting this up with a coding agent? Point it at [`docs/install.txt`](docs/install.txt).

**Port 8787 taken?** Headroom's proxy defaults to it too. Run `node ./bin/stingyroute.js doctor` to see what is on the port, then start with `--port 8788` or set `PORT`. StingyRoute never stops another process.

## What it does

- **Local spend control.** Daily paid budget caps per agent and profile, loop and compaction-livelock breakers, and free-first, free-only or paid-only routing. [Profiles and budgets](docs/docs.html#profiles-budgets).
- **Cache debugging.** The dashboard shows what every turn pays for its fixed prefix. For subscription passthrough it also lists prompt cache misses with a likely reason (not yet for API-key traffic). [Dashboard views](docs/docs.html#dashboard-views).
- **Claude Code auto-mode safety.** Requests carrying `safeguards` or `fallback_check` go to Anthropic byte for byte.
- **Computer-use optimization (opt-in).** Unchanged-screenshot dedup, pruning of old screenshots once the cache is cold, DOM and accessibility-tree filtering with the raw text recoverable through `read_blob`, and an identical-frame loop breaker. All off until you turn them on. [Settings](REFERENCE.md).
- **Smaller requests.** Tool output trimming, a split Anthropic system cache breakpoint on API traffic, and optional [cross-output line dedup](REFERENCE.md#cross-output-line-dedup-settingslinededup-srcline-dedupjs) (`settings.lineDedup`, off by default).
- **Optional extras, off by default.** [Keep the Anthropic cache warm](docs/docs.html#keep-warm), or [move side lanes to cheaper models](REFERENCE.md#side-lane-offload-for-api-key-traffic-settingsauxoffload-srcaux-offloadjs).

Works with Claude Code, Codex CLI, Gemini CLI, OpenCode, Cline, OpenClaw, OpenHands, Goose, Pi, Aider and other Anthropic, OpenAI or Gemini compatible clients. Providers include Anthropic, OpenAI, OpenRouter, Gemini, DeepSeek, Groq, Vaaya and local Ollama.

## How we measure savings

`npm run bench` replays 66 synthetic agent turns through a real proxy on loopback, with fake upstreams. No keys and no paid calls. It prices input tokens at list rates with a simulated prompt cache.

| Replay | Uncached input tok | Cache read tok | Cache write tok | Input cost |
| --- | ---: | ---: | ---: | ---: |
| Client direct, no proxy | 63,090 | 182,010 | 45,607 | $0.2651 |
| StingyRoute, split caching and line dedup off | 15,196 | 211,322 | 63,143 | $0.2160 |
| StingyRoute, default settings (line dedup off) | | | | $0.1935 |
| StingyRoute, split caching and line dedup on | 11,178 | 197,867 | 43,583 | $0.1565 |

The often quoted figure, **27.5% lower input cost**, is the last row against the second: a **fixture replay of input cost, not a live bill**. Line dedup is off by default, so do not expect that figure without turning it on. Much of the gap to "client direct" comes from the API-key fixture that sends no cache markers of its own; a client that already manages its cache well has less to gain. The corpus contains no model replies, so output and thinking tokens are not measured, and real sessions will vary.

- **Prices** are list prices per model, with cache reads and writes priced separately. The corpus's `gpt-6` is a placeholder name with an assumed price, and OpenAI cache-write fees are not modeled.
- **Net of overhead.** The bench subtracts `read_blob` retrieval tokens and keep-warm ping cost from savings. This corpus triggers neither.
- **Your own usage.** `npm run bench -- --trace <file>` prices recorded provider usage and compares it with the billed amounts in the trace.
- **Live A/B runs:** none published yet.
- **Dashboard and `stats` dollar figures are estimates, not an invoice.** They do not subtract retrieval tokens. A model with no known price, and the `stingyroute stats` comparison, use the Shadow Bill placeholder `SHADOW_BILL_INPUT_PER_1M` / `SHADOW_BILL_OUTPUT_PER_1M` (defaults `$0.50` input and `$2.00` output per 1M tokens), which is not any model's list price.

An earlier "46% fewer tokens, 48% lower cost" figure came from one 6-task run on one cheap model. It is retired.

## Compatibility and safety

- **Auto mode.** On requests carrying `safeguards` or `fallback_check`, `anthropic-beta`, the body, `safeguard_results`, tool_use IDs, error bodies and SSE pings pass through unchanged. They are never trimmed, deduplicated, offloaded or sent to another provider. With API keys this needs an Anthropic provider on `api.anthropic.com` and a `claude-` model; otherwise StingyRoute refuses the request. The bench checks these fixtures byte for byte.
- **No command rewriting.** The hooks never rewrite Bash commands. They can shorten tool output and deny loops.
- **Caching.** Where a request uses provider prompt caching, StingyRoute does not rewrite what was already sent. On routes without caching, including most free tiers, it can shorten older tool output, trim tool lists and drop thinking to fit provider limits.
- **Per-client stops.** Budget and loop stops answer in the shape the client treats as final: `429` with `x-should-retry: false` for Claude Code and OpenCode, `limit: 0` for Gemini CLI, `402` for Cline, OpenClaw and OpenHands. Never `529`.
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
