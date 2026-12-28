<p align="center">
  <img src="assets/logo.svg" width="64" height="64" alt="StingyRoute coin logo" />
</p>

<h1 align="center">StingyRoute</h1>

<p align="center">
  <b>Stop your AI agents from burning money.</b><br />
  A local proxy with daily spend caps, loop stops and prompt caching for autonomous, computer-use, and coding agents.<br />
  Works with your own API keys, or a Claude or ChatGPT subscription.
</p>

<p align="center">
  <b>Node.js 20+</b> &nbsp;·&nbsp; <b>0 npm dependencies</b> &nbsp;·&nbsp; <b>MIT</b>
</p>

Want your agent to set it up? Paste this into Claude Code, Codex or any coding agent:

```text
Set up StingyRoute on this computer. Read https://raw.githubusercontent.com/OrhoDev/stingyroute/main/docs/install.txt and follow its steps. Ask me whether I use API keys, a Claude subscription or a ChatGPT plan. Ask before you install anything else, never ask me to paste keys into this chat, and tell me how to check that it works.
```

## What is StingyRoute?

StingyRoute is a local proxy that sits between your AI agents and the model providers you already use. It works with autonomous browser and desktop agents (Freefall, browser-use, Playwright MCP, OpenClaw, OpenHands, Claude Computer Use, OpenAI Responses `computer`) as well as coding agents (Claude Code, Codex CLI, Gemini CLI, OpenCode, Cline, Goose, Pi, Aider).

It runs on `127.0.0.1:8787` on your machine, has zero npm dependencies, and sends no telemetry. Once a day it asks npm whether there is a newer version, which you can turn off with `STINGYROUTE_NO_UPDATE_CHECK=1`.

## Why StingyRoute?

API-based agents fail in quiet, expensive ways. A browser agent gets stuck clicking the same screen twenty times in a row, a noisy build log inflates every following turn, or an aggressive compressor rewrites earlier messages and silently busts your prompt cache.

StingyRoute handles that locally without getting in the way of your agent. It routes cheap turns to free tiers first if you want, caps daily paid spend per agent, stops stuck loops before the next request is billed, and shows where your tokens, screenshots, and tool calls actually went on a local dashboard.

## Quick start

You need [Node.js 20 or newer](https://nodejs.org/). If you don't have it, the installer below brings its own copy.

**Claude Code, the Claude desktop app or Codex:**

```bash
npx stingyroute
```

It finds what you use, shows what it would change and asks first. `npx stingyroute setup` does the same.

No Node.js? Paste one of these into a terminal instead. It downloads the official Node.js into `~/.stingyroute`, checks it, and then does the same setup. It needs no admin rights and does not change your PATH.

```powershell
irm https://orhodev.github.io/stingyroute/install.ps1 | iex      # Windows, in PowerShell
```

```bash
curl -fsSL https://orhodev.github.io/stingyroute/install.sh | sh    # macOS, Linux, WSL
```

**API keys:**

If a provider key is already in your environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY` or `GEMINI_API_KEY`), there is nothing to configure:

```bash
npx stingyroute start     # run the proxy and dashboard
npx stingyroute claude    # start the proxy if needed and run Claude Code through it
npx stingyroute codex     # or run Codex through it
```

Don't want to start it every time? `npx stingyroute background on` runs it in the background and starts it when you sign in to your computer. `background off` stops that.

No keys yet? Run `npx stingyroute connect`. It turns on a running Ollama, signs you in to OpenRouter in the browser, and walks you through free Gemini and Groq keys. With no other keys set up, it starts in `free-only` mode, so StingyRoute never uses a paid provider. Google and Groq do bill keys from accounts with billing turned on, so use a key without billing to stay free. Free cloud tiers have daily limits and may log or train on your prompts. Groq's free tier alone is too small for most coding agents.

**Know what will change before it changes:** say yes when setup asks, or run `npx stingyroute explain on`. Claude Code then tells you in plain words what it is about to do and which files it will touch, and waits for your OK. Turn it off any time with `npx stingyroute explain off`. See [Explain first](docs/docs.html#explain).

**What Claude Code gets (Pro, Max, Ultra, Team, Enterprise or an API key):** `npx stingyroute` adds a Claude Code plugin that shortens command output over about 12,000 characters, keeping the start and the end, and stops repeated tool calls. It covers the terminal and the desktop app's Code tab. Restart Claude Code and use it as usual, and run the same command again to update. Claude Code keeps its own login and still talks straight to Anthropic. If you have Git, you can also install it from inside Claude Code: `/plugin install stingyroute --marketplace OrhoDev/stingyroute`. A subscription has a flat price, so this doesn't lower your bill, but your usage limits may last a little longer. Routing, spend caps and the dashboard need the proxy and API keys.

**What Codex gets (a ChatGPT plan or an API key):** `npx stingyroute` adds a Codex plugin that stops repeated tool calls and asks before changes if you turned that on. Start `codex` as usual. The first time, type `/hooks` and trust the StingyRoute hooks, because Codex runs no hooks before you do. Codex keeps its own login and talks straight to OpenAI. For the dashboard and the prompt cache as well, run Codex through the proxy with `npx stingyroute codex`.

Or clone the repo and run it from there:

```bash
git clone https://github.com/OrhoDev/stingyroute.git
cd stingyroute
node ./bin/stingyroute.js start
```

With no `providers.json`, StingyRoute builds its config in memory from your environment keys and starts with a `$0.50` daily paid budget. Run `node ./bin/stingyroute.js init` to save a config, add providers, or switch between `free-first`, `free-only`, and `paid-only` routing.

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

- **A budget for each agent.** `npx stingyroute budget researcher 2` gives one agent $2 a day at `http://127.0.0.1:8787/a/researcher`. Pause it, add $1 or see what is left on the dashboard, and get Slack, Discord or webhook alerts at 80%.
- **See where a Claude plan goes.** `npx stingyroute usage` shows how much went on re-reading long conversations, breaks, models and tools, from the files on your computer. It also shows whether your limits still last as long as they did, or fill up faster for the same work. The plugin also tells you when a conversation has become long, because every reply reads all of it again.
- **Limits for each subagent.** `npx stingyroute budget --subagent-calls 60` stops a Claude Code subagent after 60 tool calls, on a subscription too, and asks it to report what it has. With API keys, `--subagents 0.50` limits what each one may spend. `--max-subagents 20` limits how many one session may start. All are off until you set them.
- **Spend control and loop stops.** A shared daily cap for all other agents, free-first waterfalls with automatic failover, and loop breakers for repeated tool calls, compaction livelocks, and identical computer-use screens.
- **Computer-use visibility.** Tracks screenshot counts, repeats, estimated image tokens, snapshot sizes, and warns on oversized or mid-session resized screenshots without modifying them.
- **Cache-safe by default.** Never rewrites already-cached prompt prefixes and passes Claude Code auto-mode checks through unchanged. Optional optimizations (arrival filters, line dedup, screenshot pruning, and DOM/accessibility-tree filtering) stay off until you enable them.
- **Providers.** Works with Anthropic, OpenAI, OpenRouter, Gemini, DeepSeek, Groq, Vaaya, and local Ollama.

## Docs

Full documentation, benchmarks, security details, and advanced options live in the docs:

- Agent / LLM overview: [docs/llms.txt](docs/llms.txt)
- Agent install guide: [docs/install.txt](docs/install.txt)
- Landing page: [docs/index.html](docs/index.html)
- Full documentation: [docs/docs.html](docs/docs.html)
- Architecture and provider reference: [REFERENCE.md](REFERENCE.md)

Made by [Orhan Hrustemović](https://hrustemovic.com).

## License

MIT. See [LICENSE](LICENSE). Your API keys stay local on your machine, and you are responsible for complying with your providers' terms.
