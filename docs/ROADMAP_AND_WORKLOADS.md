# StingyRoute Roadmap & Agent Workloads

> Living implementation plan for StingyRoute (`feat/integrate-worktrees` -> PR #6 and beyond).
> Reference research: `docs/CACHE_AND_MULTIAGENT_RESEARCH.md`.

---

## 1. Positioning: Why StingyRoute Is Distinct

Single-purpose prompt compressors (such as OptScale Kompressor or Headroom) shrink payloads going to the **same** expensive model. StingyRoute is a broader **local AI spend-control router and cache debugger**:

1. **Smart multi-provider model routing & fallback** — route easy, read-only, or auxiliary turns to cheap/free models (OpenRouter, Gemini, DeepSeek, local Ollama, Haiku/Mini) while keeping hard reasoning turns on frontier models.
2. **Subscription + API hybrid guardrails** — daily spend caps, hard circuit breakers, compaction-livelock breaker, and subscription pace warnings.
3. **Free, built-in local observability dashboard** — Cache Bust X-Ray, Turn-0 Prefix Tax breakdown, per-session & subagent/Agent-Team leaderboard, and live dollar + token savings.
4. **Cache-safe optimization** — deterministic tool-output trimming, cross-provider cache TTL/key boosters, and Anthropic cache keep-warm.
5. **Zero-dependency Node.js** — single cross-platform repo (`Windows`, `macOS`, `Linux`), easy to run and extend.

---

## 2. Already Landed on `feat/integrate-worktrees` (as of `f7da322`)

Do **not** re-implement these; build on top of them:
- Wrapper CLI (`stingyroute claude`, `stingyroute codex`) with OAuth / ChatGPT login support (`9886fb3`)
- Savings pace & subscription guardrails (`9886fb3`)
- Compaction-livelock detector & breaker (`9886fb3`)
- Oversized-body `413` clean response fix (`56aed1a`)
- Turn-0 Prefix Tax view & per-session / subagent leaderboard (`8bf993c`)
- Cross-provider prompt-cache boosters (`5d07c1d`, merged in `dc8dfe9`)
- OpenAI `/v1/responses` `prompt_cache_key` injection + 15 req/min per-key overflow warning (`f7da322`)
- Verified primary-source research notes (`docs/CACHE_AND_MULTIAGENT_RESEARCH.md`)

---

## 3. Phase 1 — Ship PR #6 (Execution Plan)

Workloads **A** and **B** touch disjoint files and can run **in parallel** in separate Claude Code worktrees (Sonnet). Merge A + B into `feat/integrate-worktrees`, then run **C** (Sonnet) and **D** (Opus 5.6) sequentially before opening PR #6.

```text
  [Workload A: trimNativeText]   (Sonnet, parallel) ──┐
                                                      ├──> Merge -> [Workload C: Docs Refresh] (Sonnet) -> [Workload D: Opus 5.6 Audit] -> PR #6
  [Workload B: Cache Keep-Warm]  (Sonnet, parallel) ──┘
```

### Workload A — Deterministic Content-Aware `trimNativeText` (Sonnet)
- **Worktree:** `trim-native`
- **Owned files:** `src/optimizer.js`, `test/cache-safe-optimizer.test.js`
- **Goal:** Upgrade `trimNativeText` with pure, position-independent, content-aware compression for non-file tool outputs (`kind !== "file"`).
- **Hard invariants:**
  - Pure function of `(text, toolName, settings, compression)` only: identical input MUST produce byte-for-byte identical output on Turn N, Turn N+1, and Turn N+2 regardless of message index.
  - Never compress `kind === "file"` or unified diffs (`looksLikeDiff(text)`). Never return an empty string. Never return output larger than input.
- **Rules (only when `text.length > 1500` and `kind !== "file"`):**
  1. **Test runner logs** (`node --test`, jest, vitest, pytest, cargo test, go test): collapse runs of >= 5 consecutive passing lines (`✔`, `✓`, `PASS `, `ok `) into `[... N passing test lines omitted ...]`. Keep 100% of failures, assertion diffs, stack traces, and final summary lines.
  2. **Build / install / progress noise:** resolve `\r` progress-bar frames to their final line; collapse runs of >= 5 repetitive package/build/download lines while keeping all warnings, errors, and final summaries.
  3. **Large repetitive JSON arrays** (> 3,000 chars, valid JSON array of >= 12 objects): deterministically keep first 3 items, any items containing error/warning/fail/exception keys or values, and last 2 items, inserting `{"_omitted": N}` in the middle. Apply only if valid JSON and size shrinks by >= 30%.
- **Verification:** `test/cache-safe-optimizer.test.js` proves byte-for-byte determinism across Turn N vs Turn N+1 indices, passing-log compression with failure preservation, file/diff immunity, and valid JSON array compression. `npm test` 0 failed.

### Workload B — Anthropic Cache Keep-Warm & Adaptive 1h TTL (Sonnet)
- **Worktree:** `cache-keep-warm`
- **Owned files:** `src/cache-keep-warm.js` (new), minimal wiring in `src/server.js`, `src/config.js`, `src/stats.js` (or existing telemetry module), `test/cache-keep-warm.test.js` (new)
- **Goal:** Prevent 5-minute Anthropic prompt-cache expirations during long builds, test suites, or user pauses, and adaptively promote idle-prone sessions to 1h cache TTL.
- **Design requirements:**
  1. **Config (safe defaults):** Add `cacheKeepWarm` settings (`enabled: false` by default on subscription OAuth passthrough so we never burn subscription rate limits unexpectedly; `enabled: true` opt-in for API-key Anthropic traffic, `intervalMs: 270000` [4.5 min], `maxPings: 11` [~50 min], `adaptiveTtl: true`).
  2. **Keep-warm scheduler (`src/cache-keep-warm.js`):**
     - Track the latest cache-marked `/v1/messages` request snapshot per session (`x-claude-code-session-id` or derived session key).
     - Cancel any pending timer immediately when a new request arrives for that session, when the proxy shuts down, or when the session is evicted.
     - On timer fire: send a minimal non-streaming clone of the last request body with `max_tokens: 1` (minimum accepted by Anthropic Messages API; drop `stream: true`, keep exact `system`, `tools`, `messages` prefix and `cache_control` markers intact).
     - Stop pinging that session immediately on: (a) first HTTP error / 429 / 401, (b) `cache_read_input_tokens === 0` in the ping response, or (c) reaching `maxPings`.
  3. **Adaptive 1h TTL:**
     - If a session previously had a cached turn, then hits an idle gap > 5 minutes and suffers a cache-expiry rewrite, automatically upgrade its `cache_control.ttl` to `"1h"` for subsequent turns in that session (when `adaptiveTtl: true` and eligible).
  4. **Telemetry & safety:**
     - Track `keepWarmPings`, `keepWarmStoppedReason`, and `adaptiveTtlPromotions` in session stats so the dashboard can surface them.
     - Never leak auth headers into logs or disk; unref timers (`timer.unref?.()`) so Node tests and CLI exits never hang.
- **Verification:** `test/cache-keep-warm.test.js` with mock upstream server proving timer firing, immediate cancel on next turn, stop on error, stop on `cache_read === 0`, `maxPings` cap, adaptive 1h promotion after >5m gap, and clean shutdown with zero dangling timers. `npm test` 0 failed.

### Workload C — Docs, README & Dashboard Copy Refresh (Sonnet, after A + B merge)
- **Owned files:** `README.md`, `docs/docs.html`, `docs/CACHE_AND_MULTIAGENT_RESEARCH.md`
- **Goal:** Bring all user-facing docs in sync with every PR #6 feature.
- **Rules:**
  - Keep `README.md` as a short TLDR; put detailed setup, config, and feature guides in `docs/docs.html`.
  - Plain, natural indie developer prose. No em dashes (`—`). No fake metrics or unverified claims.
  - Document wrappers (`stingyroute claude`, `stingyroute codex`), subscription vs API behavior, cache boosters + `prompt_cache_key` 15 rpm guard, deterministic tool-output trimming, Anthropic cache keep-warm + adaptive 1h TTL, Turn-0 Prefix Tax, Subagent Leaderboard, and compaction-livelock protection.

### Workload D — Final Full-Repo Audit & PR #6 Gate (Opus 5.6, sequential last)
- **Goal:** Deep security, concurrency, memory-leak, and cache-safety audit across the entire diff (`main..feat/integrate-worktrees`).
- **Checklist:**
  - Zero cache-busting mutations across turns (`src/optimizer.js`, `src/cache-keep-warm.js`, cache boosters).
  - Zero dangling timers, unbounded Maps/Sets, or state-lock races under parallel subagent load.
  - Zero auth-header or secret leaks in logs, errors, or dashboard endpoints.
  - All tests pass (`npm test` 0 failed), stale worktrees cleaned up, ready to push & open PR #6.

---

## 4. Phase 2 — Post-PR #6 Differentiators (Future Sprints)

Each item below is an independent future PR once PR #6 is merged and live-tested:

| ID | Feature | Impact | Notes |
| --- | --- | --- | --- |
| **E** | **System-Prompt Split Caching** | High | Insert an explicit Anthropic `cache_control` breakpoint between static system instructions and dynamic per-session context (date, git status, memory) so dynamic tail edits stop busting the static system prefix. |
| **F** | **Retrieve-by-Handle MCP Server (`stingyroute mcp`)** | High | Expose spilled/compressed tool-output blobs (`spillBlob` content-addressed handles) over a tiny local MCP server so Claude Code / Codex can retrieve exact omitted lines on demand without re-running commands. |
| **G** | **Codex Subscription WebSocket Relay** | Medium-High | Relay and deterministically compress Codex ChatGPT-plan WebSocket sessions (not just HTTP `/v1/responses`), with clear opt-out toggle when users prefer exact usage telemetry. |
| **H** | **Auxiliary / Subagent Cheap-Model Offload** | Very High | Use `x-claude-code-request-class: auxiliary` and `x-claude-code-agent-type` headers to optionally route title-gen, summarization, and read-only explorer turns to cheap/free models on API-key setups while keeping main turns 100% cache-intact. |
| **I** | **Corpus Replay Benchmark Harness (`npm run bench`)** | Medium | Replay recorded anonymized Anthropic/OpenAI session fixtures in CI to measure real billed savings (with cache read/write pricing) and enforce byte-for-byte determinism across releases. |
