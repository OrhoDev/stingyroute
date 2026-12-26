# StingyRoute pre-public checklist

For flipping `OrhoDev/stingyroute` from private to public. Status on December 26, 2026, on branch `feat/wl-p-launch-proof` (based on Phase 2 Wave 3). This replaces the earlier draft of this file (see git history at `8b38aee`).

## Checklist (competitor audit Section 6.3)

| Item | Status | Notes |
| --- | --- | --- |
| Merge Phase 2 Wave 3 to `main` | **needs user decision** | Local `main` is `a63b0bd` and does not contain Phase 2. Nothing was pushed or merged here. |
| Final Phase 2 audit, `npm test` and `npm run bench` green | **needs user decision** | Both are green on this branch. The separate Opus audit sign-off was not checked here. |
| README leads with API keys and cache safety; subscription passthrough advanced; old 46% / 48% claim removed or relabeled | **done** | The old figure is only mentioned as retired (README, `docs/docs.html`). |
| "How we measure savings" section | **done** | Dashboard figures still do not subtract `read_blob` retrieval tokens. The README says so. |
| "Compatibility and safety" section | **done** | |
| Terms note with gateway docs link | **done** | |
| Git history check: tokens, `.env`, personal paths, private prompts | **done**, one **needs user decision** | Results below. |
| LICENSE, package metadata, skill is only an install and setup helper | **done** | MIT. npm `files` now lists the shipped docs one by one, so internal notes stay out of the tarball. |
| Port 8787 conflict message | **done** | `stingyroute doctor` and `stingyroute start`. |
| Windows, macOS, Linux smoke tests on Node 20, 22, 24 | **not done** | Run here on Windows with Node 22.20.0 and 24.21.0 only. CI covers the matrix once pushed. |
| Live smoke tests: OpenCode V2, Gemini CLI native, Cline, OpenClaw | **not done** | |
| Install story | **done** for clone and run; **needs user decision** for npm | Not on npm (registry 404). `npx github:OrhoDev/stingyroute` needs the public repo with this work on the default branch; it was not tried against GitHub. A packed tarball was run locally. |
| Prepared answers to predictable questions | **not done** | Cache: bench integrity table. Auto mode: bench safeguards fixtures. Subscriptions: README Terms. Bill: none yet. Comparisons: see the Show HN draft below. |
| Docs site link | **done** for links, **needs user decision** for Pages | The site returns 404. Navigation links point at local files or GitHub. |
| Live provider-bill A/B run | **not done** | `npm run bench -- --trace <file>` is ready for the recorded usage. |

### Pages metadata left unchanged

These still name `https://orhodev.github.io/stingyroute/`. Enable Pages from `main` / `docs`, or change them:

- `docs/index.html`: canonical, `og:url`, JSON-LD `url`
- `docs/docs.html`: canonical, `og:url`
- `docs/robots.txt`: sitemap line
- `docs/sitemap.xml`: four `loc` entries

### Still open elsewhere

- Em dashes remain in `src/add-provider.js`, `src/loop-guard.js`, `src/memory-sweep.js`, `src/optimizer.js` and some tests. These predate this workload.

## Git history secret scan

Read-only, on December 26, 2026, before this branch's work was committed. 107 commits from `git rev-list --all` (every local and remote-tracking ref, stashes included) and 704 unique blobs, plus commit messages and author addresses. gitleaks and trufflehog are not installed, so this was a pattern scan: it can miss unknown key formats, and it does not cover unreferenced objects. Running gitleaks before the flip is still worthwhile.

**No real credential found.** Every key-shaped string is a test or bench fixture:

| Kind | Unique strings | First commits (examples) | Where | Redacted example |
| --- | ---: | --- | --- | --- |
| Anthropic | 15 | `f08dba3`, `05b1d5d`, `065f556`, `082079a` | `test/`, `bench/fixtures.js` | `sk-ant-...` (17 to 45 chars) |
| OpenAI style | 5 | `f08dba3`, `a2e7120`, `b1929ef` | `test/`, fake marker in `scripts/*.js` | `sk-abcd...`, `sk-test...`, `sk-live...` (a "should never land" fixture) |
| OpenRouter | 1 | `f08dba3` | `test/optimizer.test.js` | `sk-or-v...` |
| GitHub | 2 | `f08dba3`, `b1929ef` | `test/` | `ghp_abc...`, `github_...` |
| Google | 1 | `f08dba3` | `test/optimizer.test.js` | `AIzaSyA...` |
| Groq | 1 | `a1b7f71` | `test/noship.test.js` | `gsk_FAK...` |
| JWT | 3 | `8066b55`, `b1929ef`, `082079a` | `test/`, `bench/fixtures.js` | `eyJhbGc...` |
| Private key block | 1 | `174aa16` | `test/optimizer.test.js`, redaction test | PEM header |
| Discord, Whop | 0 | | | |

- **`.env` and state files:** only `.env.example` was ever committed. No `providers.json`, state files, logs or key files.
- **Authors:** only GitHub noreply addresses (`OrhoDev` and `noreply@github.com`). One `cu...@cursor.com` address appears as text inside this file's earlier version.
- **Personal usernames and home paths:** none (no `C:\Users\<name>`, no `/home/<name>`).

**Needs user decision** (not secrets, but they become public):

1. Local worktree folder paths on a `D:` drive, in `docs/ROADMAP_AND_WORKLOADS.md`, `docs/AGENT_GATEWAY_RESEARCH.md`, `docs/PHASE3_ROADMAP.md` and this file's earlier version. First commits `48efbc0`, `d139b2d`, `8b38aee`.
2. `/workspace/...` paths and references to local prompt files, in the research, competitor, roadmap and scrub documents. First commits `48efbc0`, `d139b2d`, `8b38aee`. No prompt file itself was committed.
3. Internal strategy documents (competitor audit, research, roadmaps, scrub spec and drafts, README draft, this checklist) are tracked. Decide whether they should be public. Removing them later does not remove them from history, and history was not rewritten.

## Launch copy angles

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

Why not RTK, Headroom, or Caveman? They are good tools and some of them are cache-aware too. RTK filters shell output through hooks, which is a different layer, and the two can run together. Headroom and Caveman compress context. StingyRoute is aimed at the gateway behavior around that: auto-mode conformance, per-client stop shaping, computer-use loops, and a dashboard that shows what every turn pays for its prefix (on subscription passthrough it also shows why a cache missed). One concrete example: RTK issue #4627 reports that rewriting Bash commands in hooks makes Claude Code auto mode run an extra classifier request per rewritten command. StingyRoute's hooks do not rewrite commands.

On benchmarks, I want to be upfront. The repo used to claim 46% fewer tokens and 48% lower cost from a 6-task DeepSeek eval. I retired that. What is in the README now is a deterministic replay of synthetic sessions: 27.5% lower input cost than the same replay with split caching and line dedup off (line dedup is off by default), and byte-identical forwarding on the safeguards fixtures. That is a fixture replay, not a live bill. Live provider-bill runs are next, and I will post them when I have them.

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
