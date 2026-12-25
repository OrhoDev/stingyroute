# StingyRoute Roadmap & Agent Workloads

> Living implementation plan for StingyRoute. Phase 1 (PR #6) is merged to `main`, and Phase 2 Wave 1 is integrated on `feat/phase-2-wave1`.
> Reference research: `docs/CACHE_AND_MULTIAGENT_RESEARCH.md` and `docs/AGENT_GATEWAY_RESEARCH.md`.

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

### Phase 2 Wave 2 (4 parallel Sonnet worktrees off `feat/phase-2-wave1`)

Agent-first research behind this wave: `docs/AGENT_GATEWAY_RESEARCH.md`. All four worktrees can run in parallel. Workload H should land before or alongside Workload G only in the sense that G writes the `read_blob` recovery hint into its spill marker, so G should use the marker format H documents.

#### 1. Workload A2 / Agent Guard (`sr-wl-agent-guard`, branch `feat/wl-agent-guard`)
- **Category:** Agent-first guardrails and gateway conformance
- **Primary sources:**
  - Claude Code auto mode classifier billing: https://code.claude.com/docs/en/auto-mode-classifier-billing
  - Claude Code LLM gateway protocol: https://code.claude.com/docs/en/llm-gateway-protocol
  - Claude Code errors and retries (`x-should-retry: false` on spend-limit 429): https://code.claude.com/docs/en/errors
  - OpenRouter sticky sessions via `session_id`: https://openrouter.ai/docs/features/prompt-caching
- **What to build:**
  1. **Auto-mode passthrough conformance tests:** a request carrying `anthropic-beta: dangerous-tool-use-2026-09-03` plus the `safeguards` body field must be forwarded unchanged (with trimming on and off, and with the cold-turn ledger injection), and responses must keep `safeguard_results` (final `message_delta` when streaming, top level when not), `tool_use` IDs, and `stop_reason` casing untouched, in both streamed and non-streamed responses. Fallback classifier requests marked `"fallback_check":1` inside `metadata.user_id` must not be rejected, and a 400 with `error.details.error_code` of `auto_mode_gateway_check_retired` must pass through with status and code intact. Requests with `safeguards` can be up to about 1 MB larger, so check body size limits.
  2. **Strict offload guard:** any request carrying `safeguards` or marked `fallback_check` never goes to a non-Claude model, another provider, or any offloaded path.
  3. **Dashboard counters** for requests carrying `safeguards` and responses carrying `safeguard_results`, so eligibility is visible without reading logs.
  4. **Per-agent and per-session spend caps and runaway-loop circuit breakers**, keyed by `x-claude-code-session-id` plus `x-claude-code-agent-id` (Claude Code) and session/thread metadata or `x-codex-parent-thread-id` (Codex), on top of the existing daily cap. Budget stops and hard loop stops return HTTP `429` with `x-should-retry: false` so Claude Code does not retry (it retries transient failures up to 10 times, and `CLAUDE_CODE_RETRY_WATCHDOG=1` keeps retrying). Trip only the offending agent lane. Upstream 429/529 responses pass through unchanged.
  5. **Automatic OpenRouter `session_id` forwarding for provider pinning:** `src/cache-boosters.js` already sets `session_id` to `sr-` plus the conversation key when the client sent none. Verify that key is stable per agent session and never overwrites a client-supplied `session_id` or `x-session-id`, and fix it if not.
- **Deadline:** from February 16, 2027 at 18:00 UTC (19:00 Sarajevo time), Claude Code v2.1.345 or later stops sending its own classifier requests, so a gateway that drops these fields turns auto mode into approval prompts or denials in unattended runs.

#### 2. Workload H (`sr-wl-h`, branch `feat/wl-h-retrieve-mcp`)
- **Category:** Lossless compression recovery
- **Primary sources:**
  - MCP stdio transport: https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio
  - MCP tool results (`isError`): https://modelcontextprotocol.io/specification/2026-07-28/server/tools#tool-results
  - Claude Code MCP output limits and `readOnlyHint`: https://code.claude.com/docs/en/mcp
  - OptScale Kompressor retrieve handles: https://github.com/hystax/optscale-kompressor and Headroom compress-and-retrieve: https://github.com/headroomlabs-ai/headroom
- **What to build:**
  - `stingyroute mcp` already exists as a stdio server with a `read_blob` tool (id, offset, limit in characters). Keep stdio, not Streamable HTTP.
  - Extend `read_blob` in place (one tool, keeps the upfront schema small) with line-range slicing, JSON path slicing (small built-in parser, dotted keys and array indexes only), and keyword search.
  - Accept the handle as it appears in the transcript (`blob:<id>`) as well as the bare 16-hex id.
  - Return line numbers, total line count, and a next cursor for pagination.
  - Cap each reply well under 10k tokens and under 50,000 characters (Claude Code warns above 10,000 tokens and saves text over 50,000 characters to a file), and say when output was cut.
  - Mark the tool `readOnlyHint: true`. Unknown or expired handles, bad ranges, and invalid JSON paths return `isError: true` with a hint.
  - Keep the existing strict handle validation (16 hex chars, no symlink, realpath inside the blob directory).
  - Document the spill marker format that includes the recovery hint, for Workload G.

#### 3. Workload I (`sr-wl-i`, branch `feat/wl-i-aux-subagent-offload`)
- **Category:** Multi-agent offloading
- **Primary sources:**
  - Claude Code gateway request headers and hint headers: https://code.claude.com/docs/en/llm-gateway-protocol#request-headers
  - Claude Code subagents and the cache: https://code.claude.com/docs/en/prompt-caching#subagents-and-the-cache
  - Codex client headers: https://github.com/openai/codex/blob/main/codex-rs/core/src/client.rs and https://github.com/openai/codex/blob/main/codex-rs/core/src/responses_metadata.rs
- **What to build:**
  - Multi-agent auxiliary and explorer offload that classifies traffic in this order:
    1. Claude Code hint headers (`x-claude-code-request-class`, `x-claude-code-agent-type`) when present. They are off by default behind a custom base URL, so `stingyroute claude` sets `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` for the child process.
    2. Always-sent agent-id headers (`x-claude-code-agent-id`, `x-claude-code-parent-agent-id`) to separate subagent lanes from the main lane.
    3. Codex `x-openai-subagent` (`review`, `compact`, `memory_consolidation`, `collab_spawn`), preserving `x-codex-turn-state` unchanged in both directions.
    4. Generic `x-stingyroute-role` / `x-stingyroute-agent` headers as a fallback for custom agent loops. Strip them before forwarding upstream.
  - Offload only API-key auxiliary and read-only explorer lanes, pinned per lane for the whole life of that lane. Keep `main` turns cache-intact.
  - Strictly skip requests carrying `safeguards`, requests marked `fallback_check`, and forks (`x-claude-code-agent-type: fork`), which share the parent's prefix.

#### 4. Workload G (`sr-wl-g`, branch `feat/wl-g-cheap-digests`)
- **Category:** Offloading + trimming
- **Primary source:** RTK `rtk:delegate-reads` reference pipeline (whole-file reads > 350 lines and fetched web pages > 4,000 tokens, skipping images/PDFs): https://github.com/rtk-ai/rtk/blob/develop/docs/guide/pipelines/reference-pipelines.md
- **What to build:**
  - Opt-in cheap-model digests for huge file reads (>350 lines) and fetched pages (>4k tokens), storing the raw content in `spillBlob` and writing the `read_blob` recovery hint straight into the spill marker.
  - Only digest when the saved main-model input beats the digest call's own cost plus likely later retrieval calls.
  - Never digest code the agent is about to edit, diffs, images, PDFs, or binaries. Generated once at hook time so later turns resend identical bytes.

### Phase 2 Wave 3 (Sonnet, after Wave 2 is integrated)

Research-backed order (see `docs/AGENT_GATEWAY_RESEARCH.md`, Section 4.3):

1. **Session-pinned credential/key pools:** multiple keys or accounts per provider, pinned by session at first request, with 60s cooldowns on 401/403/429/5xx. Only pick a different credential for a new session or after the pinned session's cache is cold (claude-code-router: https://github.com/musistudio/claude-code-router/blob/main/packages/core/src/providers/credential-pool.ts).
2. **System-prompt split caching:** an explicit Anthropic `cache_control` breakpoint at the end of the static system prefix, keeping the attribution block first, staying within 4 breakpoints including those Claude Code already set, and placing it the same way on every turn.
3. **Backward-only cross-message line dedup:** replace repeated runs of >= 3 lines (>= 120 chars) in later tool outputs with a reference to the earlier full copy, without touching earlier messages (Kompressor DESIGN.md: https://github.com/hystax/optscale-kompressor/blob/main/docs/DESIGN.md).
4. **`npm run bench`:** corpus replay of anonymized Anthropic/OpenAI fixtures, with multi-agent fixtures (subagent lanes, workflow fan-out, compaction, scheduled wakes) and `safeguards` passthrough fixtures that assert byte-identical forwarding.

Then, lower priority:

5. **Codex WebSocket relay:** relay Codex ChatGPT-plan WebSocket sessions, keeping `x-codex-turn-state` and incremental payloads unchanged.
6. **Scheduled/heartbeat traffic view:** label likely scheduled wakes (requests on an existing session after an idle gap longer than the cache TTL, for example OpenClaw 30-minute heartbeats versus Claude Code `/loop` 4m45s warm runs) and allow ledger injection only on cold wakes. Do not offload a main-conversation heartbeat.
7. **Cold-turn recompaction:** only after the provider cache has already expired (lean-ctx: https://github.com/yvgude/lean-ctx/blob/main/rust/crates/lean-ctx-proxy/src/cold_prefix.rs).

Still optional from the earlier Workload J list: opt-in stable tool-description slimming (fixed on turn 1 only) and WebFetch helper-call page caching (verify first that those helper calls route through StingyRoute).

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
