# StingyRoute pre-launch checklist

Before flipping `OrhoDev/stingyroute` from private to public. Checked against GitHub `main` (`a63b0bd`) on December 26, 2026. Phase 2 Wave 3 lives on the local branch `feat/phase-2-wave3` (`67f2671`), which is not pushed, so Wave 3 details that could not be checked from the box are listed as items to verify on your PC.

Blunt status: the code is in better shape than the public story. The README on `main` still leads with subscription setup, still carries the 46%/48% DeepSeek claim, and still links a docs site that returns 404. Those are the things a skeptical HN reader will find in the first minute.

## 1. Blockers (must do before flipping public)

- [ ] **Merge Wave 3 into `main` first.** `main` is at `a63b0bd` and does not contain Phase 2. The README draft describes Wave 3 features, so publishing it on top of current `main` would advertise things that are not there. Confirm what is on `main` before merging, since it moved during Wave 3 integration.
- [ ] **Final Phase 2 audit signed off.** `npm test` and `npm run bench` green on the merged `main`, on Windows, macOS, and Linux if you can.
- [ ] **Scan the full git history for secrets.** History becomes public with the repo. A quick read-only pass on the box over all 163 commits on the 3 remote branches (`main`, `feat/subscription-passthrough`, `fix/rescan-hardening`) found no committed `.env`, `providers.json`, state files, or logs, and the key-shaped strings it found are all in `test/` and look like fixtures (`sk-ant-abcdef...`, `...SECRET`, `...TOKEN`). Commit emails are only the GitHub noreply address and `cursoragent@cursor.com`. That pass did not cover the unpushed Wave 3 branches and is not a substitute for a real scanner. Run `gitleaks git .` or `trufflehog git file://.` on your PC across all branches, including `feat/phase-2-wave3` and the worktree branches, and look for `D:\stingyroute` paths and private prompts.
- [ ] **Replace the README with the repositioned draft** (`/workspace/stingyroute_README_draft.md`). It leads with API keys, moves subscription passthrough to an Advanced section with a terms note, and retires the old claim. Before dropping it in, check these against Wave 3:
  - [ ] The exact command that prints per-runtime setup snippets. On `main`, `stingyroute setup` only accepts `claude-sub` or `codex-sub`, so the draft points to `docs/docs.html` instead of `stingyroute setup <runtime>`. If Wave 3 added runtime targets, use that command.
  - [ ] Whether `package.json` on Wave 3 has a `"bench"` script. `main` does not, and `main`'s `scripts/bench.js` is a live benchmark against a running proxy, not the corpus replay.
  - [ ] Remove the live-bill placeholder line from the README if no live runs exist at launch, or fill it in.
  - [ ] Confirm `docs/docs.html` on Wave 3 actually contains the per-runtime setup snippets the README points to.
  - [ ] The bench table: client direct `$0.2651`, J off `$0.2160`, split + dedup `$0.1565`, 27.5% over J off, up to 60.4% on `api-agent-fleet`, 0.0% change on `safeguards-passthrough`, 66 turns. These come from the Wave 3 integration report. Re-run `npm run bench` and paste the real output.
  - [ ] Which computer-use features are opt-in. The roadmap says "opt-in where behavior changes what the model sees".
- [ ] **Retire the old `46% fewer tokens / 48% lower cost` claim everywhere**, not just the README. On `main` it also appears in `docs/docs.html` (line 591) and `docs/index.html` (line 113). Check `docs/llms.txt`, `docs/install.txt`, `REFERENCE.md`, and `skills/stingyroute/SKILL.md` too.
- [ ] **Fix the Shadow Bill baseline.** Unknown models are priced at `SHADOW_BILL_INPUT_PER_1M` / `SHADOW_BILL_OUTPUT_PER_1M`, defaulting to `$0.50` / `$2.00` per 1M (`src/config.js` on `main`). Either price unknown models from a real reference model, or label those dollar figures "estimate, placeholder price" on the dashboard and in `stingyroute stats`. Do not use Shadow Bill numbers in any public claim.
- [ ] **Fix the 404 docs links.** `https://orhodev.github.io/stingyroute/` and `/docs.html` both return 404 today, and the repo has Pages disabled (`has_pages: false`). `docs/` already has `index.html`, `docs.html`, and `.nojekyll`. Enable Pages from `main` / `docs` after the repo is public (Pages on private repos needs a paid plan), or point the links at the local files until then. The same URL is also in `.claude-plugin/plugin.json` (homepage), `docs/install.txt`, `docs/llms.txt`, `skills/stingyroute/SKILL.md`, and the canonical/OG tags, `robots.txt`, and `sitemap.xml` under `docs/`. Those canonical tags are fine once Pages is live.
- [ ] **Subscription wording outside the README.** `main`'s CLI help says "Use your Claude Pro/Max plan through StingyRoute" and "Use your ChatGPT Plus/Pro plan through StingyRoute". Reword to "forward your own local Claude Code / Codex login (advanced, see terms)" so the public story matches.
- [ ] **License and package metadata.** `LICENSE` is MIT, `package.json` says `"license": "MIT"`, and `bin` points at `./bin/stingyroute.js`. All good on `main`. Re-check on Wave 3, and update the `description`, which still says "free-tier TPM/TPD waterfall, cache-safe prefix alignment, DOM slimming, and loop breaker".
- [ ] **`.gitignore`.** It covers `.env`, `providers.json`, state and stats files, locks, `blobs/`, and `*.log`. Add `STINGYROUTE_PHASE2_PROMPTS.md` (and any Phase 3 prompts or local notes) if those files exist in the repo folder, and confirm `npm pack --dry-run` does not include them. `package.json` `files` already limits the npm tarball to listed paths.
- [ ] **Em dash sweep.** Search `README.md`, `REFERENCE.md`, `docs/`, and `skills/` for the em dash character (U+2014). The result should be empty.

## 2. High-value credibility upgrades (strongly recommended before Show HN / X / Reddit)

- [ ] **Capture 1 or 2 live provider-bill A/B runs.** Same tasks, same model, with and without StingyRoute. Screenshot the Anthropic or OpenAI usage dashboard, record cache-read and cache-write tokens, turns per task, and solve rate. Put the result in the README placeholder. Kompressor publishes real Terminal-Bench 2.1 bills, so a fixture replay alone will look weak next to it.
- [ ] **Publish the per-fixture bench table.** Cache reads, cache writes, and prefix changes per fixture, with and without StingyRoute, including the safeguards fixtures. Target is 0 unexpected prefix changes.
- [ ] **Report net savings.** Subtract `read_blob` retrieval tokens and keep-warm ping cost.
- [ ] **Install story.** `stingyroute` is not on npm (registry returns 404). Either publish it, or document `npm link` / running `node ./bin/stingyroute.js`. Until then, do not write `npx stingyroute`.
- [ ] **Port 8787 clash.** Document `--port` and `PORT` (both work on `main`). Ideally `stingyroute doctor` or `start` detects another proxy on the port, such as Headroom, and says so plainly.
- [ ] **30-second GIF or screenshot** of the dashboard showing stable cache hits, plus a visual loop breaker or budget stop firing.
- [ ] **Live smoke tests** for OpenCode V2, Gemini CLI native routes, Cline, and OpenClaw. The runtime research still lists open questions for these.
- [ ] **Prepare answers** for: "Does it break the cache?", "Does it break auto mode?", "Is subscription proxying allowed?", "Show the bill.", "Why not RTK, Headroom, or Caveman?"

## 3. Launch copy angles

### Show HN title

```text
Show HN: StingyRoute, a local proxy for coding agents that leaves prompt caches and Claude Code auto mode alone
```

### Show HN first comment

```text
I built StingyRoute because most of my agent spend was going to things I could see but not control: cache misses after something rewrote an earlier turn, subagents looping on the same screenshot, and budget stops that the client just retried.

It is a zero-dependency Node proxy that runs on 127.0.0.1 between a coding agent and your provider. The rules it follows:

- Never rewrite an earlier turn. Dedup only looks backward, and screenshot and DOM filtering only touch the turn that just arrived.
- Pass Claude Code auto-mode traffic through byte for byte: anthropic-beta, safeguards, safeguard_results, tool use IDs, error bodies, SSE pings. Requests carrying safeguards or fallback_check never get offloaded or deduplicated.
- Never rewrite Bash commands in hooks.
- When a budget or loop stop fires, answer in the shape the client treats as final: 429 with x-should-retry: false for Claude Code and OpenCode, a Google "limit: 0" error for Gemini CLI, a non-retryable 4xx for Cline and OpenClaw. Never 529.

Why not RTK, Headroom, or Caveman? They are good tools and some of them are cache-aware too. RTK filters shell output through hooks, which is a different layer, and the two can run together. Headroom and Caveman compress context. StingyRoute is aimed at the gateway behavior around that: auto-mode conformance, per-client stop shaping, computer-use loops, and a dashboard that shows why a cache missed (Cache Bust X-Ray, Turn-0 Prefix Tax). One concrete example: RTK issue #4627 reports that rewriting Bash commands in hooks makes Claude Code auto mode run an extra classifier request per rewritten command. StingyRoute's hooks do not rewrite commands.

On benchmarks, I want to be upfront. The repo used to claim 46% fewer tokens and 48% lower cost from a 6-task DeepSeek eval. I retired that. What is in the README now is a deterministic replay of recorded sessions: 27.5% lower input cost than the same replay with the newest optimizations off, and byte-identical forwarding on the safeguards fixtures. That is a fixture replay, not a live bill. Live provider-bill runs are next, and I will post them when I have them.

On subscriptions: the README leads with API keys. There is an optional local passthrough for your own Claude Code or Codex login that forwards it unchanged to Anthropic or OpenAI, and the README notes Anthropic's December 8, 2026 Usage Policy on routing consumer subscriptions. If you care about that, use API keys.

Happy to hear where it breaks.
```

### X launch post

```text
StingyRoute is public.

A local proxy for Claude Code, Codex, OpenCode, Gemini CLI, Cline and others. It cuts repeated tool output without rewriting cached turns, passes Claude Code auto-mode checks through unchanged, and stops runaway agents with errors each client treats as final.

Bring your own API keys. Zero dependencies, no telemetry.

Benchmarks are labeled for what they are: fixture replay, not a live bill.
github.com/OrhoDev/stingyroute
```

Before posting the X copy, fill in or remove the benchmark line depending on whether live runs exist, and only post once the repo is actually public.
