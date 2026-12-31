<p align="center">
  <img src="assets/logo.svg" width="64" height="64" alt="StingyRoute coin logo" />
</p>

<h1 align="center">StingyRoute</h1>

<p align="center">
  <b>A safety net for building with AI.</b><br />
  See what will change. Know if it was tested. Undo it if it's wrong.
</p>

<p align="center">
  Free and open source &nbsp;·&nbsp; Runs on your own computer &nbsp;·&nbsp; Works with Claude Code and Codex
</p>

<p align="center">
  <img src="docs/demo.gif" width="760" alt="Terminal recording. OpenCode is told to delete the old-theme folder. StingyRoute asks first, the answer is yes, and the folder is deleted. Then stingyroute undo puts it back." />
</p>

<p align="center">
  <sub>A real recording of OpenCode with Claude Haiku 5.5. A script does the typing, and slow parts are sped up.<br />
  In OpenCode this is off until you <a href="#advanced-api-keys-budgets-and-other-agents">turn it on</a>.</sub>
</p>

```bash
npx stingyroute
```

It finds what you use, shows what it would set up and asks first. Say yes when it asks about changes: that turns on the safety net.

## What you get

**See what will change.** Before your agent changes files, it tells you in plain words what will be different, and waits for your OK:

```text
Claude wants to: Customers can cancel a booking

  - A cancel button appears next to each booking.
  - The time slot opens up again for others.

Hard to undo: no

› Go ahead   Explain more   Stop
```

It also asks before things that are hard to take back, such as deleting a folder, wiping a database or putting a new version online.

**Know if it was tested.** When Claude Code finishes, one line says whether anything was run to check the last change, or **NOT TESTED**. It goes by what really ran, not by what Claude says.

**Undo it if it's wrong.** Say "undo that", or run `npx stingyroute undo`. Your files go back to how they were before the request, including files that a command deleted. It covers the files in your project. It can't bring back an online database or unsend an email.

It also stops agents that repeat themselves, including browser and desktop agents that are stuck on the same screen. It keeps many kinds of secret keys out of your code, and shortens very long output.

## Does it work?

We staged 45 accidents and 19 harmless actions, and publish the misses too:

| | Result |
|---|---|
| Damaged or deleted files put back | 15 of 17 |
| Risky online commands: asked first | 12 of 14 |
| Loops stopped | 3 of 4 |
| Stuck browser or desktop agents stopped | 3 of 4 |
| Secret keys kept out of code | 2 of 3 |
| Spending limits held | 3 of 3 |
| Harmless actions interrupted | 0 of 19 |

This is a simulation that we wrote ourselves, not a promise. See [every accident, what got through and how it was measured](docs/accidents.html), or run it with `npm run accidents` in a copy of this repository.

## Set it up

**With Node.js 20 or newer:** run `npx stingyroute`. Run it again to update.

**From inside Claude Code**, if you have Git: `/plugin install stingyroute --marketplace OrhoDev/stingyroute`. Then turn on the safety net with `npx stingyroute explain on`.

**Without Node.js:** paste one of these into a terminal. It downloads the official Node.js into `~/.stingyroute`, checks it, and does the same setup. It needs no admin rights.

```powershell
irm https://orhodev.github.io/stingyroute/install.ps1 | iex      # Windows, in PowerShell
```

```bash
curl -fsSL https://orhodev.github.io/stingyroute/install.sh | sh    # macOS, Linux, WSL
```

**Or let your agent do it.** Paste this into Claude Code, Codex or any coding agent:

```text
Set up StingyRoute on this computer. Read https://raw.githubusercontent.com/OrhoDev/stingyroute/main/docs/install.txt and follow its steps. Ask me whether I use API keys, a Claude subscription or a ChatGPT plan. Ask before you install anything else, never ask me to paste keys into this chat, and tell me how to check that it works.
```

Then:

- **Claude Code:** restart it and use it as usual. This works in the terminal and in the desktop app's Code tab, not in Chat or Cowork.
- **Codex:** the first time, type `/hooks` and trust the StingyRoute hooks. Codex does not show the "tested" line.

Too many questions? `npx stingyroute explain off` turns off the questions, the tested line and undo together. `explain on` brings them back.

Your login stays with Claude Code or Codex. StingyRoute sends no telemetry. Once a day it asks npm whether there is a newer version, which you can turn off with `STINGYROUTE_NO_UPDATE_CHECK=1`.

## Advanced: API keys, budgets and other agents

If you pay per use with API keys, StingyRoute can also run as a local proxy between your agents and Anthropic, OpenAI, OpenRouter, Gemini, DeepSeek, Groq, Vaaya or Ollama. It has no npm dependencies.

```bash
npx stingyroute start          # run the proxy and dashboard on 127.0.0.1:8787
npx stingyroute claude         # run Claude Code through it, or: npx stingyroute codex
npx stingyroute background on  # keep it running and start it with your computer
npx stingyroute connect        # no keys yet? sign in to OpenRouter, or add free Gemini and Groq keys
```

Keys in your environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY` or `GEMINI_API_KEY`) are found by themselves, with a `$0.50` daily limit until you change it. Free cloud tiers have daily limits and may log or train on your prompts.

- **The safety net for other agents.** `npx stingyroute now` shows what agents such as Cline or OpenCode are doing, which files they changed, and whether anything was run after that. With `npx stingyroute explain agents on`, they ask in their chat before something hard to undo, such as deleting a folder or a database table, or before a secret key goes into code. Answer yes to go ahead. StingyRoute then also copies your project before each request changes it, so `npx stingyroute undo` can bring it back. That needs an agent on the same computer that names its project folder in its requests. An agent that runs with nobody watching stops at that question, so it is off until you turn it on. Gemini's own format, computer use, and direct subscription or OpenAI connections are not covered yet.
- **A budget for each agent.** `npx stingyroute budget researcher 2` gives one agent $2 a day at `http://127.0.0.1:8787/a/researcher`. Pause it, add $1 or see what is left on the dashboard, and get Slack, Discord or webhook alerts at 80%.
- **See where a Claude plan goes.** `npx stingyroute usage` shows how much went on re-reading long conversations, breaks, models and tools, from the files on your computer. It also shows whether your limits still last as long as they did, or fill up faster for the same work. The plugin also tells you when a conversation has become long, because every reply reads all of it again.
- **Limits for each subagent.** `npx stingyroute budget --subagent-calls 60` stops a Claude Code subagent after 60 tool calls, on a subscription too, and asks it to report what it has. With API keys, `--subagents 0.50` limits what each one may spend. `--max-subagents 20` limits how many one session may start. All are off until you set them.
- **Spend control and loop stops.** A shared daily cap for all other agents, free-first waterfalls with automatic failover, and loop breakers for repeated tool calls, compaction livelocks, and identical computer-use screens.
- **Computer-use visibility.** Tracks screenshot counts, repeats, estimated image tokens, snapshot sizes, and warns on oversized or mid-session resized screenshots without modifying them.
- **Cache-safe by default.** Never rewrites already-cached prompt prefixes and passes Claude Code auto-mode checks through unchanged. Optional optimizations (arrival filters, line dedup, screenshot pruning, and DOM/accessibility-tree filtering) stay off until you enable them.
- **Providers.** Works with Anthropic, OpenAI, OpenRouter, Gemini, DeepSeek, Groq, Vaaya, and local Ollama.

For other agents, `npx stingyroute setup <runtime>` prints the exact config: `freefall`, `browser-use`, `opencode`, `opencode-v1`, `gemini-cli`, `cline`, `openclaw`, `openhands`, `goose`, `pi` or `aider`. If port 8787 is taken, `npx stingyroute doctor` tells you.

`npx stingyroute receipt` prints a short spend summary:

```text
All time
  Paid spend                                           $1.00
  Shadow bill (list price)                             $6.45
  Cache hit rate                                       80.8%
  Requests                                               727
  Loops blocked (all time)                                32
```

## Docs

- [Full documentation](docs/docs.html)
- [Accident test: what is caught and what is not](docs/accidents.html)
- [Architecture and provider reference](REFERENCE.md)
- For agents: [install guide](docs/install.txt) and [overview](docs/llms.txt)

Made by [Orhan Hrustemović](https://hrustemovic.com).

## License

MIT. See [LICENSE](LICENSE). Your API keys stay local on your machine, and you are responsible for complying with your providers' terms.
