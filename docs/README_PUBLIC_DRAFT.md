<p align="center">
  <img src="assets/logo.svg" width="64" height="64" alt="StingyRoute coin logo" />
</p>

<h1 align="center">StingyRoute</h1>

<p align="center">
  Local spend control, prompt-cache debugging, and computer-use optimization for coding agents.<br />
  Built so it never breaks your prompt cache or Claude Code auto mode.
</p>

<p align="center">
  <b>Node.js 20+</b> &nbsp;·&nbsp; <b>0 npm dependencies</b> &nbsp;·&nbsp; <b>MIT</b>
</p>

StingyRoute is a local proxy that sits between your coding agent and the model providers you already pay for. It trims and deduplicates repeated tool output without changing anything the provider has already cached, passes Claude Code auto-mode checks through untouched, stops runaway agents with errors each client treats as final, and shows you where your tokens and cache misses go on a local dashboard.

Works with Claude Code, Codex CLI, OpenCode, Gemini CLI, Cline, OpenClaw, Goose, Pi, and other Anthropic, OpenAI, or Gemini compatible clients. Runs on your machine, binds to `127.0.0.1` by default, and sends nothing to us.

## Quick start (your own API keys)

```bash
git clone https://github.com/OrhoDev/stingyroute.git
cd stingyroute
npm install        # nothing to download, StingyRoute has no dependencies
node ./bin/stingyroute.js init    # paste the API keys you have, leave the rest blank
node ./bin/stingyroute.js start
node ./bin/stingyroute.js doctor  # checks config, keys, and client URLs
```

The proxy and dashboard run on `http://127.0.0.1:8787`. Point your client at `http://127.0.0.1:8787/v1` (Anthropic and OpenAI style clients) and use your real provider keys. Gemini CLI uses the native `/v1beta` routes. If something else already uses port 8787 (Headroom's proxy defaults to it too), start with `--port 8788` or set `PORT`.

For Claude Code or Codex with API keys, one command starts the proxy if needed and points that one CLI at it:

```bash
node ./bin/stingyroute.js claude [args...]
node ./bin/stingyroute.js codex [args...]
```

Setup snippets for OpenCode, Gemini CLI, Cline, OpenClaw, Goose, Pi, and Aider are in [the docs](docs/docs.html). Setting this up with a coding agent? Point it at [`docs/install.txt`](docs/install.txt).

## What makes it different

- **Cache-safe by design.** Earlier turns are never rewritten. Repeated lines in later tool output are replaced with a reference to the earlier copy (backward-only dedup), the Anthropic system prompt gets a split cache breakpoint placed the same way on every turn, and unchanged screenshots or DOM boilerplate are only filtered on the turn they arrive. Credential pools are pinned per session, so a warm session never moves to another key.
- **Auto-mode safe.** `anthropic-beta`, `safeguards`, `safeguard_results`, tool_use IDs, error bodies, and SSE pings pass through byte-identical. Requests that carry `safeguards` or `fallback_check` are never offloaded, deduplicated, or sent to another provider. The hooks never rewrite Bash commands, so auto mode does not pay for an extra classifier call per command.
- **Computer-use loop protection.** Unchanged screenshots become a one-line reference, old screenshots are pruned only when the cache is already cold, repeated DOM and accessibility-tree boilerplate is stripped with the raw tree saved for `read_blob`, and an identical-frame loop breaker stops a lane that keeps sending the same screen. Screenshot dedup and pruning are opt-in.
- **Stops that actually stop.** A budget stop, loop stop, or visual loop stop only hits the lane that caused it, and answers in the shape that client treats as final: `429` with `x-should-retry: false` for Claude Code and OpenCode, a Google error with `limit: 0` for Gemini CLI, and a non-retryable 4xx for Cline and OpenClaw. Never `529`, which clients retry.
- **Spend guardrails and a local dashboard.** Daily paid budget caps, runaway loop and compaction-livelock breakers, plus Cache Bust X-Ray and Turn-0 Prefix Tax views that show why a cache missed. Everything stays on your machine.

## Benchmarks

**The old claim is retired.** Earlier versions of this README said a DeepSeek eval sent "46% fewer tokens" at "48% lower cost". That was a 6-task run on one cheap model, and it is not a number we stand behind anymore.

What we measure now is `npm run bench`, a deterministic replay of recorded, anonymized Anthropic and OpenAI sessions (66 turns, including subagent lanes, workflow fan-out, compaction, and scheduled wakes):

| Replay mode | Input cost |
| --- | --- |
| Client direct, no proxy | $0.2651 |
| Through StingyRoute, split caching and line dedup off | $0.2160 |
| Through StingyRoute, split caching + line dedup | $0.1565 |

That is **27.5% lower input cost than the same replay with split caching and line dedup off**, and up to 60.4% on the `api-agent-fleet` fixture. The `safeguards-passthrough` fixture shows 0.0% change, meaning those requests were forwarded byte-identical. `npm test` passes 988 tests (0 failed, 2 skipped).

Read this correctly:

- This is a **fixture replay of input cost**, priced at list rates. It is not a live provider bill, it does not measure output tokens, and real sessions will vary.
- Dollar figures on the dashboard are estimates at API list price, not an invoice.

**Live provider-bill runs:** not published yet. When we have them, they go here: _[placeholder: live A/B on real tasks, provider usage dashboard totals and cache-hit rates, with and without StingyRoute, same model, turns and solve rate reported]_.

## Advanced: local subscription passthrough

Optional and off by default. If you use Claude Code with a Claude Pro/Max login, or Codex CLI with a ChatGPT login, StingyRoute can sit in front of that CLI on your own machine:

```bash
node ./bin/stingyroute.js setup claude-sub   # or: setup codex-sub
node ./bin/stingyroute.js start
```

It only forwards your own local login, unchanged, to Anthropic or OpenAI. It works on loopback only, never writes the token to disk or logs, and never shares or pools accounts. Do not set `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` in that shell, since either one replaces your subscription login.

Provider terms apply to you. Anthropic's Usage Policy (effective December 8, 2026) prohibits services that route requests through consumer subscriptions, and Anthropic's Claude Code docs say developers may not collect, store, or intermediate claude.ai credentials. Anthropic's gateway docs do describe pointing `ANTHROPIC_BASE_URL` at a gateway while your claude.ai login stays the active credential. Whether local passthrough fits those terms is your call, so read them before turning it on. If you would rather not think about it, use API keys.

## Docs

- Full docs: [`docs/docs.html`](docs/docs.html) (the hosted copy at https://orhodev.github.io/stingyroute/docs.html goes live once GitHub Pages is enabled for this repo)
- Architecture and provider reference: [`REFERENCE.md`](REFERENCE.md)
- Agent install guide: [`docs/install.txt`](docs/install.txt)

## License

MIT. See [LICENSE](LICENSE).
