# StingyRoute Roadmap & Agent Workloads

> Living implementation plan for StingyRoute. Phase 1 (PR #6) is merged to `main`, Phase 2 Wave 1 is integrated on `feat/phase-2-wave1`, Phase 2 Wave 2 is integrated on `feat/phase-2-wave2`, and Phase 3 is integrated on `feat/phase-3`.
> Reference research: `docs/CACHE_AND_MULTIAGENT_RESEARCH.md`, `docs/AGENT_GATEWAY_RESEARCH.md`, and `docs/AGENT_RUNTIMES_RESEARCH.md`.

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

## 3. Phase 1: PR #6 (Landed)

Phase 1 shipped. PR #6 (`feat/integrate-worktrees`) was merged to `main` as `ccace7b`.

- **Workload C (landed):** Docs, README and dashboard copy refresh for every PR #6 feature.
- **Workload D (landed):** Final full-repo audit and PR #6 gate, including the Claude Code v2.1.304+ tool-search passthrough check (`defer_loading`, `tool_reference`, tool-search `anthropic-beta`; Claude Code docs: https://code.claude.com/docs/en/errors, since v2.1.305 a 400/422 makes Claude Code retry with all tools loaded upfront, which inflates the Turn-0 prefix tax).

---

## 4. Phase 2: Post-PR #6 Workloads (Backed by Primary-Source Research)

### Phase 2 Wave 1 (Landed on `feat/phase-2-wave1`, HEAD `cdc5c18`)

Wave 1 is integrated and committed on the local integration branch `feat/phase-2-wave1` (`D:\stingyroute\sr-phase2-wave1`). Do not re-implement these; Wave 2 branches off this branch.

- **Workload E (`9371f1e`):** User-turn model affinity (`src/affinity.js`), warm-cache break-even check, and automatic stall escalation.
- **Workload F (`3b736ab`):** Hook-time deterministic CLI filters (`src/cli-filters.js` for git, grep/rg, ls/tree/find, linters/typecheckers) and unchanged file re-read references (`src/reread.js`).
- **ET-Lite session ledger + output-token waste (`ee664bc`):** Zero-LLM-call session state ledger (`src/ledger.js`, injected only on cold turns and opt-in) and output-token waste tracking (`src/output-waste.js`).
- **Dashboard v2 (`67b9675` + `cdc5c18`):** Simpler horizontal layout, collapsible diagnostics, and live per-model usage tracking (`modelUsage`).

Original Wave 1 design notes, kept for reference:

- **Workload E sources:** LiteLLM Complexity Router (`cache_aware_routing`, `classification_mode: user_turn`, `session_affinity`, `stall_escalation_enabled`): https://github.com/BerriAI/litellm/blob/main/litellm/router_strategy/complexity_router/README.md and 9router session-pinned combo routing: https://github.com/decolua/9router/blob/main/open-sse/services/combo.js
- **Workload F sources:** RTK `PostToolUse` hook filters: https://github.com/rtk-ai/rtk, 9router proxy-level port of RTK filters: https://github.com/decolua/9router, lean-ctx unchanged re-read references: https://github.com/yvgude/lean-ctx/blob/main/docs/reference/02-daily-use.md

### Phase 2 Wave 2 (Landed on `feat/phase-2-wave2`)

Wave 2 is integrated and committed on the local integration branch `feat/phase-2-wave2` (`D:\stingyroute\sr-phase2-wave2`), branched from `feat/phase-2-wave1` (`5d97a51`). Do not re-implement these; Wave 3 branches off `feat/phase-2-wave2`.

- **Workload A2 / Agent Guard (`1ee8e67`):** Claude Code auto-mode conformance (`src/auto-mode.js`), native Anthropic-only route for `safeguards` and `fallback_check` requests (`src/guarded-api.js`), per-agent and per-session budgets and runaway-loop breakers (`src/agent-guard.js`), and the thinking / tool call / prose output split on the dashboard.
- **Workload H (`789b6ea`):** `read_blob` on `stingyroute mcp` extended in place with line, section (JSON path) and match modes (`src/blob-slice.js`), plus the documented spill marker format.
- **Workload I (`bb4823a`):** Opt-in auxiliary and explorer side-lane offload for API-key traffic (`src/aux-offload.js`) and opt-in side-lane effort and output caps (`src/lane-caps.js`).
- **Workload G (`9be8984`):** Opt-in cheap-model digests for large file reads and fetched pages, generated at hook time (`src/digest.js`).
- **Integration fix (`3791729`):** Auto mode answers `safeguards` and `fallback_check` requests before the side-lane policies run, so `noteGuardedLane` now records them for the lane. An explorer lane that sends one still stays native, and an explorer or heartbeat lane still stays uncapped, from then on. These requests are never offloaded or capped.

### Phase 2 Wave 3 (3 parallel Sonnet worktrees off `feat/phase-2-wave2`)

Research behind this wave: `docs/AGENT_GATEWAY_RESEARCH.md` (Section 4.3) and `docs/AGENT_RUNTIMES_RESEARCH.md`. The three workloads run in parallel from `feat/phase-2-wave2`:

- `D:\stingyroute\sr-wl-j` on `feat/wl-j-polish`
- `D:\stingyroute\sr-wl-k` on `feat/wl-k-computer-use`
- `D:\stingyroute\sr-wl-l` on `feat/wl-l-agent-runtimes`

#### 1. Workload J (`sr-wl-j`, branch `feat/wl-j-polish`): Session-Pinned Pools, Split Caching, Line Dedup & Benchmark
- **Category:** Cache-safe polish and measurement
- **Primary sources:**
  - claude-code-router credential pool: https://github.com/musistudio/claude-code-router/blob/main/packages/core/src/providers/credential-pool.ts
  - Kompressor DESIGN.md (backward-only dedup): https://github.com/hystax/optscale-kompressor/blob/main/docs/DESIGN.md
- **What to build:**
  1. **Session-pinned credential/key pools:** multiple keys or accounts per provider, pinned by session at first request, with 60s cooldowns on 401/403/429/5xx. Only pick a different credential for a new session or after the pinned session's cache is cold. Never move a warm session.
  2. **Anthropic system-prompt split caching:** an explicit `cache_control` breakpoint at the end of the static system prefix, keeping the attribution block first, staying within 4 breakpoints including those Claude Code already set, and placing it the same way on every turn.
  3. **Backward-only cross-message line dedup:** replace repeated runs of >= 3 lines (>= 120 chars) in later tool outputs with a reference to the earlier full copy, without touching earlier messages. Deterministic per tool result so later turns resend identical bytes.
  4. **`npm run bench` corpus replay:** anonymized Anthropic/OpenAI fixtures, including multi-agent fixtures (subagent lanes, workflow fan-out, compaction, scheduled wakes) and `safeguards` passthrough fixtures that assert byte-identical forwarding.
- **Lower priority, only if time allows:** Codex WebSocket relay (keep `x-codex-turn-state` and incremental payloads unchanged), cold-turn recompaction (only after the provider cache has already expired; lean-ctx: https://github.com/yvgude/lean-ctx/blob/main/rust/crates/lean-ctx-proxy/src/cold_prefix.rs), opt-in stable tool-description slimming (fixed on turn 1 only), and WebFetch helper-call page caching (verify first that those helper calls route through StingyRoute). The scheduled/heartbeat traffic view moved to Workload L.

#### 2. Workload K (`sr-wl-k`, branch `feat/wl-k-computer-use`): Computer-Use and Browser Loop Optimization
- **Category:** Screenshot and DOM heavy agent loops
- **Builds on:** the existing image sidecar (`src/image-cache.js`), blob spill (`src/blobs.js`), `read_blob` recovery (`src/blob-slice.js`), and the agent guard loop breakers (`src/agent-guard.js`).
- **What to build:**
  1. **Unchanged-screenshot dedup on arrival:** SHA-256 hash the incoming screenshot and compare it with the prior screenshot in the same session. When identical, replace the incoming screenshot with a 1-line stub `[unchanged screenshot, same as turn N, blob:ID]`. Only the arriving turn is changed; earlier turns are never mutated.
  2. **Cold-boundary-only old-screenshot pruning:** keep only the last K screenshots, and only when the cache is already cold or the turn is already being compacted. Never prune warm turns.
  3. **Deterministic DOM / accessibility-tree boilerplate filtering:** strip repeated boilerplate deterministically, spill the raw tree to `blob:ID`, and add the `read_blob` recovery hint in the spill marker format.
  4. **Identical-frame visual loop breaker:** trip with `429` and `x-should-retry: false` when N consecutive turns return identical screenshot hashes, or show no-op click/scroll loops. Trip only the offending lane.
- **Rules:** opt-in where behavior changes what the model sees, deterministic output, no mutation of earlier turns, and `safeguards` / `fallback_check` requests stay untouched.

#### 3. Workload L (`sr-wl-l`, branch `feat/wl-l-agent-runtimes`): 2026 Multi-Runtime Support
- **Category:** Agent runtime compatibility beyond Claude Code and Codex
- **Primary source:** `docs/AGENT_RUNTIMES_RESEARCH.md` (Sections 0, 7, 8 and 9)
- **What to build:**
  1. **Multi-runtime header auto-detection table:** OpenCode V2 `x-opencode-session-id` as the lane and `x-opencode-parent-session-id` for child lanes, checked before the generic `x-opencode-session` (Cline and OpenClaw send that one too); Goose `agent-session-id`; Pi session headers (`x-session-id`, `session-id`, `x-client-request-id`); `User-Agent` detection for `Cline/` and `GeminiCLI`. Fall back to the existing Claude Code, Codex and `x-stingyroute-*` signals.
  2. **Per-client budget-stop error shaping:** `429` plus `x-should-retry: false` for Claude Code and OpenCode; a Google-shaped error with `"limit: 0"` wording, or `400`, for Gemini CLI; a non-retryable 4xx for Cline and OpenClaw unless a smoke test shows a better stop. Never return 529 to clients that retry all 5xx.
  3. **Native Gemini inbound routes:** `/v1beta/models/{model}:generateContent`, `:streamGenerateContent`, and `:countTokens`, plus `/p/<profile>/...` variants. Read the model from the URL path, accept `x-goog-api-key` and `Authorization`, stream SSE cleanly, and preserve `thoughtSignature`. API key or gateway auth only; Gemini CLI Google login stays on hooks and MCP.
  4. **Per-runtime setup snippets and `stingyroute doctor` checks:** copy-paste configs for OpenCode V2/V1, Gemini CLI, Cline, OpenClaw, OpenHands, Goose, Pi and Aider; URL suffix checks per dialect; a warning when OpenCode Responses WebSocket transport is enabled; a warning when OpenClaw lacks `compat.supportsPromptCacheKey: true`.
  5. **Idle-gap scheduled-wake detection and OpenRouter `session_id` mapping:** label likely scheduled wakes for runtimes with no session header (OpenClaw, Cline, OpenHands) by idle gap per client, model and credential, without offloading main-session wakes. Map any detected runtime session header to OpenRouter `session_id` on turn 1 only, and never overwrite a client `session_id` or `prompt_cache_key`.
- **Skip:** Roo Code (shut down May 15, 2026) and Gemini CLI Google login proxying.

### Phase 3 (Integrated on `feat/phase-3`): Cheapening and launch proof

Plan and sources: `docs/PHASE3_ROADMAP.md` and `docs/PHASE3_CHEAPENING_RESEARCH.md`.

- **Workload M (`feat/wl-m-ttl-pricing`):** 5m or 1h cache advice per lane, applied only on cold starts and only with `STINGYROUTE_TTL_APPLY=1`. Cold-resume cost reports, read-only OpenAI 12h advice, the Haiku 5.5 tier above 100k tokens in offload choice, and a Shadow Bill at real model prices.
- **Workload N (`feat/wl-n-thinking-mcp`):** exact thinking tokens where providers report them, advisory MCP schema diagnostics, tool-search fallback detection, and cost per tool call that adds up to the request cost.
- **Workload O (`feat/wl-o-arrival-filters`):** opt-in filters for arriving tool output (`STINGYROUTE_ARRIVAL_FILTERS=1`), replayed byte for byte, with the raw output in `read_blob`.
- **Workload P (`feat/wl-p-launch-proof`):** three-way bench comparison, prefix-change count, recorded usage traces, doctor port check, public README and `docs/PRE_PUBLIC_CHECKLIST.md`.

**Measured (fixture replay, not a live bill):** TTL advice applied 21.8% lower input cost on its 9 lanes, arrival filters 4.7% lower on their 21 sessions after retrieval cost, 0 unexpected prefix changes, 8 of 8 auto-mode turns byte-identical. No live A/B run has been done.

**Left out on purpose:** LLMLingua, warm compaction, mid-session tool pruning, proxy diff/apply rewriting, aggressive downgrades, tight `max_tokens`, semantic caching and per-message effort injection.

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

### Agent-Gateway Anti-Patterns (12 more, from `docs/AGENT_GATEWAY_RESEARCH.md`)

These add to the 12 above and matter most for autonomous and multi-agent traffic:

1. **Stripping or rewriting `anthropic-beta`, `safeguards`, `safeguard_results`, `tool_use` IDs, `stop_reason` casing, or error bodies:** breaks auto mode server checks and Claude Code recovery retries.
2. **Offloading a request that carries `safeguards`, or a fallback classifier request marked `fallback_check`, to another provider or a non-Claude model:** the review cannot come back.
3. **Assuming gateway hint headers are present behind `ANTHROPIC_BASE_URL`:** they are off by default unless `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1`.
4. **Returning a retryable 429 or 529 for a StingyRoute budget stop:** clients retry up to 10 times, and unattended watchdog sessions keep retrying. Use `429` with `x-should-retry: false`.
5. **Buffering streams or dropping SSE pings:** causes stalls and idle timeouts, and cut responses cause no-verdict denials.
6. **Gateway-side tool pruning, reordering, or description edits mid-session:** invalidates the whole cache, and tool search already defers MCP tools.
7. **Switching a subagent lane's model mid-lane, or rewriting a fork's model:** forks share the parent's prefix.
8. **Moving a warm session to another credential, provider, or OpenRouter endpoint after a 429.**
9. **Overwriting a client `prompt_cache_key` or `session_id`.**
10. **Adding many MCP retrieval tools that load upfront when tool search is off.**
11. **Semantic response caching for agent turns** (same as anti-pattern 10 above).
12. **Digesting code the agent must edit, diffs, images, or PDFs:** digests lose exact identifiers.
