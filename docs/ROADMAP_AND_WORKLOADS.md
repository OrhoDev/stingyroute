# StingyRoute Roadmap & Agent Workloads

> Living implementation plan for StingyRoute (`feat/integrate-worktrees` -> PR #6 and beyond).
> Reference research: `docs/CACHE_AND_MULTIAGENT_RESEARCH.md`.

---

## 1. Positioning: Why StingyRoute Is Distinct

Single-purpose prompt compressors (such as OptScale Kompressor or Headroom) shrink payloads going to the **same** expensive model. StingyRoute is a broader **local AI spend-control router and cache debugger**:

1. **Smart multi-provider model routing & fallback:** route easy, read-only, or auxiliary turns to cheap/free models (OpenRouter, Gemini, DeepSeek, local Ollama, Haiku/Mini) while keeping hard reasoning turns on frontier models.
2. **Subscription + API hybrid guardrails:** daily spend caps, hard circuit breakers, compaction-livelock breaker, and subscription pace warnings.
3. **Free, built-in local observability dashboard:** Cache Bust X-Ray, Turn-0 Prefix Tax breakdown, per-session & subagent/Agent-Team leaderboard, and live dollar + token savings.
4. **Cache-safe optimization:** deterministic tool-output trimming, cross-provider cache TTL/key boosters, and Anthropic cache keep-warm.
5. **Zero-dependency Node.js:** single cross-platform repo (`Windows`, `macOS`, `Linux`), easy to run and extend.

---

## 2. Already Landed on `feat/integrate-worktrees` (as of `a2eac55`)

Do **not** re-implement these; build on top of them:
- Wrapper CLI (`stingyroute claude`, `stingyroute codex`) with OAuth / ChatGPT login support (`3e60ab5`)
- Savings pace & subscription guardrails (`3e60ab5`)
- Compaction-livelock detector & breaker (`3e60ab5`)
- Oversized-body `413` clean response fix (`fb0fdea`)
- Turn-0 Prefix Tax view & per-session / subagent leaderboard (`e036292`)
- Cross-provider prompt-cache boosters (`dd66f3f`, merged in `4fa56bc`)
- OpenAI `/v1/responses` `prompt_cache_key` injection + 15 req/min per-key overflow warning (`0a4f182`)
- Verified primary-source research notes (`docs/CACHE_AND_MULTIAGENT_RESEARCH.md`)
- **Workload A (`d5a4daa`):** Deterministic content-aware `trimNativeText` (test logs, build/install noise, large repetitive JSON arrays)
- **Workload B (`4b9a537`, merged in `a2eac55`):** Anthropic cache keep-warm & adaptive 1h TTL (both switches default to off; subagent-safe timers; daily-budget enforced)

---

## 3. Phase 1: Ship PR #6 (Remaining Sequential Gates)

### Workload C: Docs, README & Dashboard Copy Refresh (Sonnet)
- **Owned files:** `README.md`, `docs/docs.html`, `REFERENCE.md`
- **Goal:** Bring all user-facing docs in sync with every PR #6 feature (`main..HEAD`).
- **Rules:**
  - Keep `README.md` as a short TLDR; put detailed setup, config, and feature guides in `docs/docs.html` and `REFERENCE.md`.
  - Plain, natural indie developer prose. No em dashes. No fake metrics or unverified claims.
  - Document wrappers (`stingyroute claude`, `stingyroute codex`), subscription vs API behavior, cache boosters + `prompt_cache_key` 15 rpm guard, deterministic tool-output trimming, Anthropic cache keep-warm + adaptive 1h TTL (noting both switches default to off), Turn-0 Prefix Tax, Subagent Leaderboard, and compaction-livelock protection.

### Workload D: Final Full-Repo Audit & PR #6 Gate (Opus 5.6, sequential last)
- **Goal:** Deep security, concurrency, memory-leak, and cache-safety audit across `main..HEAD`.
- **Checklist:**
  1. `src/optimizer.js`: check the Codex edge case where `cat`/`shell` reads a large JSON file through Bash/shell and gets sampled by the JSON-array compressor; guard or tighten if needed.
  2. `src/cache-keep-warm.js` + `src/passthrough-claude.js` + `src/router.js`: verify zero dangling timers, zero unbounded Maps, strict daily-budget enforcement, zero auth-header leaks, and that subscription keep-warm stays strictly off by default.
  3. **Claude Code v2.1.304+ tool-search passthrough check:** verify `defer_loading`, `tool_reference` blocks, and the tool-search `anthropic-beta` header pass through untouched on both passthrough and routed/offloaded turns (Claude Code docs: https://code.claude.com/docs/en/errors — since v2.1.305, a 400/422 makes Claude Code retry with all tools loaded upfront, inflating Turn-0 prefix tax).
  4. Zero cross-turn prefix mutations across all native Anthropic & Responses trimmers/boosters.
  5. State-lock concurrency, shutdown cleanup, and dashboard XSS/origin checks.
  6. All tests pass (`npm test` 0 failed), stale worktrees removed, ready to push & open PR #6.

---

## 4. Phase 2: High-ROI Post-PR #6 Workloads (Backed by Primary-Source Research)

Each workload below is an independent future PR after PR #6 ships and is live-tested. Ordered by real-world impact.

### Workload E (Priority 1): Cache-Aware Offload Decisions & Stall Escalation
- **Category:** Offloading & Smart Routing
- **Primary sources:**
  - LiteLLM Complexity Router (`cache_aware_routing`, `classification_mode: user_turn`, `session_affinity`, `stall_escalation_enabled`): https://github.com/BerriAI/litellm/blob/main/litellm/router_strategy/complexity_router/README.md
  - 9router session-pinned combo routing (retains model across session for prompt cache; switches only when classifier confidence >= 80%): https://github.com/decolua/9router/blob/main/open-sse/services/combo.js
- **What to build (~300-500 lines + tests):**
  1. **User-turn affinity (`user_turn` mode):** classify the model tier once when a new user prompt arrives and hold that model across every tool continuation in the turn instead of re-classifying every tool round.
  2. **Warm-cache break-even check:** before offloading a turn from a warm primary model to a cheaper model, compare `warmModel.cacheReadPrice * lastObservedCacheReadTokens` against `cheapModel.freshInputPrice * estimatedPromptTokens`. Keep the warm model when rewriting the prefix on the cheap model would actually cost more.
  3. **Stall escalation:** if an offloaded cheap model repeats the same tool call or hits consecutive errors (using existing loop/error telemetry), automatically escalate one tier for the next attempt.
- **Cache-safety:** Protects warm caches instead of busting them; uses observed `cache_read` from the prior response rather than needing a provider tokenizer.

### Workload F (Priority 2): Hook-Time Specialized CLI Filters & Unchanged File Re-Read References
- **Category:** Pre-Context Tool Trimming
- **Primary sources:**
  - RTK (Rust Token Killer) `PostToolUse` hook filters (filters once before output enters conversation history, so later turns resend identical bytes with zero cache risk): https://github.com/rtk-ai/rtk
  - 9router proxy-level port of RTK filters (selects filter by inspecting first 1 KB of tool output): https://github.com/decolua/9router
  - lean-ctx unchanged re-read references ("an eligible unchanged re-read returns a compact reference instead of repeating the file"): https://github.com/yvgude/lean-ctx/blob/main/docs/reference/02-daily-use.md
- **What to build (~600-1,000 lines plain JS + tests):**
  1. Upgrade StingyRoute's existing `PostToolUse` hook with dedicated, deterministic filters for:
     - `git status` and `git log` (compact branch/file/commit summaries)
     - `grep` / `rg` (group matches by file, cap repetitive context lines)
     - `ls` / `tree` / `find` (compact directory grouping)
     - Linter/typechecker output (`eslint`, `tsc`, `ruff`, `clippy` — group by rule/file, keep every error location)
  2. **Unchanged file re-read reference (hook-side):** track `(sessionId, filePath, contentHash)` in the hook; when the agent reads the exact same unchanged file again in the same session, return a compact reference pointing to the earlier read instead of re-injecting hundreds of lines.
- **Cache-safety:** 100% cache-safe because filtering happens *before* the text enters the client's transcript. Leave diffs alone unless huge, and never mutate file reads inside the HTTP proxy.

### Workload G (Priority 3): Cheap-Model Digests for Huge File Reads & Fetched Pages
- **Category:** Offloading + Trimming
- **Primary source:**
  - RTK `rtk:delegate-reads` reference pipeline (routes whole-file reads > 350 lines and fetched web pages > 4,000 tokens to a cheap model, skipping images/PDFs): https://github.com/rtk-ai/rtk/blob/develop/docs/guide/pipelines/reference-pipelines.md
- **What to build:**
  - Opt-in hook/MCP pipeline (building on StingyRoute's existing cheap delegation in `mcp.js` and `spillBlob`): when a whole-file read exceeds ~350 lines or a fetched page exceeds ~4,000 tokens, delegate summarization/extraction to a cheap model, store the raw content in a blob handle, and return the concise digest + recovery handle to the main agent.
- **Cache-safety:** Safe because the digest is generated once at hook time and stays fixed in history. Strictly limit to read-only file reads and fetched pages (never edits or binary/image/PDF reads).

### Workload H (Priority 4): Retrieve-by-Handle MCP Server (`stingyroute mcp`)
- **Category:** Lossless Compression Recovery
- **Primary sources:**
  - OptScale Kompressor MCP retrieve handles (`ref:k_...`): https://github.com/hystax/optscale-kompressor
  - Headroom compress-and-retrieve pattern: https://github.com/headroomlabs-ai/headroom
- **What to build:**
  - Expose spilled/compressed tool-output blobs (`spillBlob` content-addressed handles) via a tiny local MCP server so Claude Code / Codex can fetch exact omitted lines or JSON slices on demand without re-running expensive commands.

### Workload I (Priority 5): Auxiliary & Subagent Cheap-Model Offload
- **Category:** Multi-Agent Offloading
- **Primary source:** Anthropic LLM Gateway Protocol headers (`x-claude-code-request-class`, `x-claude-code-agent-type`, documented in `docs/CACHE_AND_MULTIAGENT_RESEARCH.md`).
- **What to build:**
  - On API-key setups, allow routing `x-claude-code-request-class: auxiliary` (title generation, summarization) and configured read-only explorer subagents to cheap/free models while keeping `main` turns 100% cache-intact.

### Workload J (Priority 6): Additional Targeted Optimizations (Smaller / Lower Priority)
- **System-Prompt Split Caching:** Insert an explicit Anthropic `cache_control` breakpoint between static system instructions and dynamic per-session context (date, git status, memory) so dynamic tail edits stop busting the static system prefix.
- **Opt-In Stable Tool-Description Slimming:** Context Mode trims tool descriptions >= 1,500 bytes at a sentence boundary <= 420 chars on turn 1 while preserving tool order and cache marks (https://contextmode.ai/docs/how-saving-works); Kompressor measured a captured Claude Code request at 64.5% tools, with 72% of tool bytes being description prose (https://github.com/hystax/optscale-kompressor/blob/main/docs/DESIGN.md §12.10). Must be fixed on turn 1 and opt-in (shortening descriptions can affect tool choice).
- **Backward-Only Cross-Message Line Dedup:** Replace repeated runs of >= 3 lines (>= 120 chars) in *later* tool outputs with `[... N lines omitted; shown in full earlier in this conversation]` without touching earlier messages (Kompressor DESIGN.md §5.12a; ~+1.33 percentage points on top of per-output compressors, ~200 lines).
- **Cold-Turn Recompaction:** Only when the provider cache has *already* expired (useful on subscriptions where keep-warm is off), compact stale/superseded reads once and replay those exact decisions on later turns (lean-ctx: https://github.com/yvgude/lean-ctx/blob/main/rust/crates/lean-ctx-proxy/src/cold_prefix.rs; Kompressor DESIGN.md §12.10). Lower priority until keep-warm is live-tested.
- **WebFetch Helper-Call Page Caching:** Split the fetched page from the question on Claude Code WebFetch helper calls and mark the page for caching so repeat questions on the same page hit cache (Context Mode: https://contextmode.ai/docs/prompt-caching). Verify first that these helper calls route through StingyRoute.
- **Session-Pinned Account / API Key Pools:** Support multiple keys/accounts per provider with 60s cooldowns on 401/403/429/5xx, strictly pinned per session so caches stay warm (claude-code-router: https://github.com/musistudio/claude-code-router/blob/main/packages/core/src/providers/credential-pool.ts).
- **Codex Subscription WebSocket Relay:** Relay and deterministically compress Codex ChatGPT-plan WebSocket sessions (not just HTTP `/v1/responses`), with opt-out toggle when users prefer exact usage telemetry.
- **Corpus Replay Benchmark Harness (`npm run bench`):** Replay recorded anonymized Anthropic/OpenAI session fixtures in CI to measure real billed savings (with cache read/write pricing) and enforce byte-for-byte determinism across releases.

---

## 5. Verified Anti-Patterns (Do NOT Build These)

Research across 12 competing repos and Anthropic's primary docs confirmed these popular ideas either **bust prompt caches**, **hurt coding accuracy**, or **carry ToS risk**:

1. **Per-turn complexity switching without session affinity** (RouteLLM, ClawRouter): throws away a warm prompt cache mid-loop.
2. **Unpinned round-robin across accounts or models:** moves a live session off its warm cache.
3. **Replacing stale or superseded file reads while the cache is warm:** Kompressor calculated rewriting a 20k-token suffix to drop a 2k-token stale read takes ~125 further turns to break even.
4. **Stripping old thinking blocks or changing thinking/effort settings mid-session:** Anthropic's caching docs (https://platform.claude.com/docs/en/build-with-claude/prompt-caching) explicitly state both invalidate the message cache, and edited signed thinking blocks can be rejected.
5. **Removing or mutating old images across turns:** Anthropic lists adding/removing images as invalidating the message cache; query-dependent image compression (Headroom) shifts bytes between turns.
6. **Dynamic mid-session tool pruning:** mutating tool definitions mid-session invalidates the entire prompt cache.
7. **Relevance-scored compression against the current user prompt:** Kompressor removed this after finding it made 292 payloads compress differently every turn for almost zero gain.
8. **Eliding function bodies from code:** On Claude Code, Kompressor observed elided bodies fetched back 57% of the time, costing extra full-prefix round trips.
9. **Compressing unified diffs:** Almost never fires and breaks usable patches (already guarded in `trimNativeText`).
10. **Semantic response caching (Bifrost / OmniRoute):** Replaying an old answer to a similar agent turn risks returning stale tool calls.
11. **Changing terse/"caveman" output prompts mid-session** or **converting text context into images (9router `pxpipe`)**: breaks cache or risks misreading exact identifiers/code.
12. **SDK fingerprint imitation (`ccproxy` "compliance shaping"):** Not a savings feature and carries Terms of Service risk.
