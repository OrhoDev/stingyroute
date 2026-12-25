# StingyRoute agent-first gateway research

Research date: December 26, 2026. Scope: what StingyRoute should add in Wave 2 (Workloads G, H, I plus auto-mode classifier compatibility and agent-first additions) and Wave 3 (Workload J plus benchmarks), with a focus on autonomous and multi-agent traffic.

Baseline read first: /workspace/stingyroute_roadmap.md and /workspace/STINGYROUTE_PHASE2_PROMPTS.md. Wave 1 on feat/phase-2-wave1 already has user-turn affinity, warm-cache break-even, stall escalation, hook-time CLI filters, unchanged re-read references, the zero-LLM-call session ledger, output-token waste tracking, and the horizontal dashboard with per-model usage. The 12 verified anti-patterns in roadmap Section 5 still apply and are not repeated as proposals here.

Code-state note: observations about StingyRoute code were first taken from an older box snapshot (3165a29, PR #5 merge) and were re-checked on December 26, 2026 against feat/phase-2-wave1 at cdc5c18 (D:\stingyroute\sr-phase2-wave1). The notes below describe that branch. Workload branches cut from feat/phase-2-wave1 should still confirm the exact lines they touch.

---

## 0. Executive summary

1. **Auto mode classifier compatibility is a passthrough requirement, not a new endpoint.** There is no separate classifier endpoint for a gateway to implement. A local gateway at 127.0.0.1:8787 keeps auto mode eligible when it forwards the request anthropic-beta header (which carries the value dangerous-tool-use-2026-09-03) together with the request body field safeguards, returns responses and streaming events unchanged including safeguard_results (in the final message_delta event when streaming, or at the top level of a non-streaming response), and never rewrites tool_use IDs. From February 16, 2027 at 18:00 UTC, Claude Code v2.1.345 or later stops sending its own classifier requests, so a gateway that drops these fields turns auto mode into approval prompts, or into denials in -p runs, background sessions, agent team panes, Desktop routines, and the Agent SDK.
2. **The fallback classifier requests must not be rejected or rerouted.** When server checks do not reach a session, Claude Code sends its own classifier requests and marks some of them with "fallback_check":1 inside the metadata.user_id JSON string. A gateway must not reject those, and must preserve a 400 whose error.details.error_code is auto_mode_gateway_check_retired.
3. **Claude Code gateway hint headers are off by default behind a custom base URL.** x-claude-code-request-class, x-claude-code-agent-type, x-claude-code-compaction, x-claude-code-context-compacted, x-claude-code-prev-tool-durations and x-claude-code-prompt-id are only sent to an ANTHROPIC_BASE_URL gateway when CLAUDE_CODE_GATEWAY_HINT_HEADERS=1. Workload I must not assume they are present. The always-present headers are x-claude-code-session-id, and on spawned agents x-claude-code-agent-id and x-claude-code-parent-agent-id.
4. **Codex already sends agent-role headers.** Source shows x-openai-subagent with values such as review, compact, memory_consolidation and collab_spawn, plus x-codex-parent-thread-id, x-codex-window-id, and the sticky routing token x-codex-turn-state that must be replayed unchanged within a turn. That gives Workload I an agent-agnostic classification path without inventing headers.
5. **Highest-ROI agent-first upgrades:** (a) auto-mode passthrough audit and regression test, (b) per-agent and per-session budgets with runaway-loop breakers that answer with a non-retryable error, (c) retrieve-by-handle built on the existing stdio stingyroute mcp server and read_blob tool, (d) session-pinned credential pools, (e) OpenRouter session_id stickiness, (f) classification of auxiliary, compaction, heartbeat and cron traffic for telemetry first and offload second.
6. **Turn-0 MCP schema bloat is mostly already solved by Claude Code itself** when tool search stays intact. The gateway job is to not break defer_loading and tool_reference, not to prune tools.

---

## 1. Claude Code auto mode classifier billing and the LLM gateway protocol

### 1.1 What the notice means

Source: https://code.claude.com/docs/en/auto-mode-classifier-billing

- In auto mode a classifier checks actions such as shell commands and network requests. Where server-side checks are on, the server performs most checks as part of the session's own model requests.
- The notice "We're changing auto mode to no longer charge for classifier requests in Claude Code. However, this session isn't eligible." means the server checks are not reaching the session, so Claude Code makes its own classifier requests, which count toward token usage unless the API has stopped accepting them.
- The most common cause is an LLM gateway or proxy that strips or rewrites request headers, drops unrecognized request fields, or edits responses.
- On a Pro, Max, Ultra, or Team plan, the user never sees the notice. The notice is about billed classifier requests on API-key, cloud, and Enterprise-style credentials. The functional risk after the cutoff applies to gateway sessions generally.

### 1.2 Exact gateway requirements

Source: https://code.claude.com/docs/en/auto-mode-classifier-billing#make-the-session-eligible and https://code.claude.com/docs/en/llm-gateway-protocol#beta-header-and-body-field-pairs

Where the upstream accepts the format the gateway receives, Claude Code expects the gateway to pass requests and responses through unchanged:

| Direction | Requirement |
| :- | :- |
| Request | Forward the anthropic-beta header and the safeguards body field unchanged. They travel as a pair. The review beta value is currently dangerous-tool-use-2026-09-03. On Amazon Bedrock InvokeModel, forward the anthropic_beta body field in place of the header, and keep safeguards in the body. |
| Response | Return responses and streaming events without dropping fields or rewriting tool-use IDs. Keep safeguard_results. |
| Streaming location | safeguard_results appears in the final message_delta event, or at the top level of a non-streaming response. Source: https://code.claude.com/docs/en/llm-gateway-protocol#compare-a-logged-auto-mode-request |
| Allowlists | If a gateway allows anthropic-beta values by name, it must allow dangerous-tool-use-2026-09-03 and still forward safeguards. |
| Size | Requests with safeguards can be up to about 1 MB larger, so request size limits matter. |

Failure symptoms, from the same pages and https://code.claude.com/docs/en/permission-modes#server-side-classifier-review:

- If the pair or the results are removed, tool-use IDs are rewritten, or a 400 names the value or field, Claude Code can fall back to its own classifier requests.
- Cut-short or unreadable responses end in denials with no verdict ("The server returned no safety verdict").
- If a hook or mod changes an action's input after the server review, Claude Code can deny the action with no verdict.
- From v2.1.319, ANTHROPIC_BASE_URL sessions with feature-flag fetching turned off by a variable can already have no fallback.

### 1.3 Dates and versions

Source: https://code.claude.com/docs/en/auto-mode-classifier-billing#when-the-fallback-ends

- From February 16, 2027, 18:00 UTC (19:00 Sarajevo time), if CLAUDE_CODE_AUTO_MODE_SERVER=0 is set, Claude Code v2.1.345 or later no longer sends its own classifier requests on any provider. Outside cloud sessions it also ignores the 0 and asks the server to check each action that needs a check.
- On the Anthropic API, directly or through ANTHROPIC_BASE_URL, server checks also stay on from that date if CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1.
- Behind a gateway, approval prompts or denials can already replace Claude Code's own classifier requests, whatever CLAUDE_CODE_AUTO_MODE_SERVER is set to.
- Keep checks by updating to v2.1.345 or later, making the gateway pass the checks through, and testing as described below.
- Sessions without server checks from that date include non-Claude model sessions, sessions behind a gateway that does not forward what the checks need, and regions without the checks yet.
- On v2.1.337 or later, Claude Code denies instead of asking in -p runs, background sessions, agent teammates' split panes, Desktop routines, and by default the Agent SDK. It also denies instead of asking when autoMode.soft_deny or autoMode.hard_deny rules come from managed settings or --settings.
- Changelog 2.1.339 added a warning that auto mode's built-in safety check is ending for sessions that connect directly or through a gateway and do not get the server-side check. Source: https://code.claude.com/docs/en/changelog

### 1.4 Environment variables that interact

- CLAUDE_CODE_AUTO_MODE_SERVER=0 turns server checks off. Remove it once the gateway passes checks through. It is temporary and may be removed later.
- Before February 16, 2027, CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1 with CLAUDE_CODE_AUTO_MODE_SERVER unset turns server checks off, except as the protocol page describes. If a gateway needs CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1, set CLAUDE_CODE_AUTO_MODE_SERVER=1 to keep server checks. Source: https://code.claude.com/docs/en/llm-gateway-protocol#debug-auto-mode-checks
- CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS does not strip the auto mode review beta value and safeguards field in sessions where that review stays on, and does not strip the OAuth anthropic-beta value subscription auth requires. Source: https://code.claude.com/docs/en/llm-gateway-protocol#disable-pre-release-capabilities
- Restart Claude Code after changes. /clear is not enough.

### 1.5 How to verify a gateway

Source: https://code.claude.com/docs/en/llm-gateway-protocol#debug-auto-mode-checks

1. Use Claude Code v2.1.345 or later. Earlier versions can miss a gateway that changes tool-use IDs.
2. Run claude --permission-mode auto through the gateway.
3. Read the Auto mode server row in /status before the first prompt, ask Claude to run a shell command, then read it again.
4. Enabled both times and the command ran means the gateway returns safeguard_results. The test covers streamed responses only, so non-streaming responses need a separate check.
5. Enabled both times but "auto mode's check had no usable answer" or "gave no verdict" points to timeouts, buffering, or response rewriting.
6. A change to Disabled or "Not reaching this session" after the reply means compare a logged request on both sides of the gateway.
7. Compare the first request that reached the gateway with a safeguards field: the safeguards field, the dangerous-tool-use-2026-09-03 beta value, safeguard_results, and the tool_use IDs. Check tool-use IDs first if the message is "Auto mode couldn't check this action".
8. /status also has an Auto mode server row for any session: Enabled while server checks decide actions, Disabled once the session fell back. Source: https://code.claude.com/docs/en/auto-mode-classifier-billing#why-the-notice-appears

### 1.6 Fallback classifier requests and error codes

Source: https://code.claude.com/docs/en/llm-gateway-protocol#fallback_check-in-metadata.user_id

- Claude Code adds "fallback_check":1 to the JSON string in metadata.user_id on some of its own classifier requests when server checks do not reach a session. Do not reject a request with that key. After some rejections, Claude Code denies the action.
- Where the API stopped accepting these requests, it returns a 400 whose error.details.error_code is auto_mode_gateway_check_retired. If the gateway rewrites errors, keep the 400 status and keep that code in error.details.error_code or the message.
- Classifier requests skip the rest of Claude Code's system prompt, so the attribution block can be the only body marker identifying them as Claude Code traffic. Source: https://code.claude.com/docs/en/llm-gateway-protocol#system-prompt-attribution-block
- Default classifier model for Claude Code's own classifier requests is Claude Sonnet 5. Source: https://code.claude.com/docs/en/permission-modes#default-classifier-model

### 1.7 Subscription versus API behavior behind a gateway

Source: https://code.claude.com/docs/en/llm-gateway

- Setting only ANTHROPIC_BASE_URL, without a gateway credential or company sign-in, does not replace the subscription. A saved claude.ai login stays the active credential, so subscription limits and billing apply.
- Gateways that pass subscription traffic to Anthropic must forward Authorization and the OAuth capability in anthropic-beta.
- While a gateway credential variable or apiKeyHelper is active, requests carry that credential instead of the subscription login, and traffic is billed per token to the credential owner.
- Anthropic does not support routing Claude Code to non-Claude models through a gateway. Non-Claude model sessions are listed among sessions without server checks after the cutoff.

### 1.8 Other gateway protocol rules that affect StingyRoute

Source: https://code.claude.com/docs/en/llm-gateway-protocol

- Endpoints: POST /v1/messages (inference posts to /v1/messages?beta=true), optional /v1/messages/count_tokens, and a best-effort HEAD /api/hello connection-warming probe that can be rejected without breaking anything.
- Forward anthropic-version and anthropic-beta unchanged, plus Authorization for claude.ai logins. Treat anthropic-* headers and body fields as open lists, not allowlists.
- Streaming: do not buffer. Relay the full event sequence through message_delta and message_stop. Relay SSE ping events, because Claude Code aborts a stream that goes idle past its streaming idle timeout, and pings may be the only bytes during long thinking.
- Response headers to return: content-type text/event-stream on streams; retry-after as integer seconds (outside CLAUDE_CODE_RETRY_WATCHDOG, a value above 60 stops retries); x-should-retry unchanged; anthropic-ratelimit-unified-* unchanged, because Claude Code uses them on a 429 to tell a plan limit or spend cap from a temporary throttle.
- Forward error bodies unmodified. Claude Code matches recovery retries on upstream error wording. A rewritten error can trigger extra retries. Changelog 2.1.348 fixed auto mode behind a gateway sending a message up to 13 times when the gateway refused it with an unexplained 400 or 422.
- System array: forward it unchanged and keep the attribution block first. Do not convert system to a string. From v2.1.181 the attribution block is stable for the life of a conversation behind a custom base URL.
- Prompt caching: forward cache_control wherever it appears. If a gateway removes markers while returning success, the whole history bills as uncached input every turn. Source also: https://code.claude.com/docs/en/prompt-caching#where-the-cache-lives
- Tool search: behind ANTHROPIC_BASE_URL, forward defer_loading fields and tool_reference blocks with their anthropic-beta value. Since v2.1.304 tool search is on by default behind a gateway. On v2.1.305 or later a 400 or 422 makes Claude Code retry without tool search and load MCP tools upfront. Source: https://code.claude.com/docs/en/mcp#tool-search-through-a-gateway
- Changelog 2.1.354: fixed auto mode blocking safe actions behind gateways that send the stop reason END_TURN in capitals. Do not change stop_reason casing.
- Custom model names: use Claude Code v2.1.348 or later when a gateway model name contains the ID of an older model than it serves. Skip v2.1.347.

### 1.9 What this means for the StingyRoute code (feat/phase-2-wave1)

Re-checked on feat/phase-2-wave1 at cdc5c18:

- Request headers: clientHeaders in src/passthrough-common.js forwards everything except a small hop-local set, so anthropic-beta should pass. Good.
- Request body: trimmedPayload sends the raw bytes when nothing was trimmed, and splices only changed JSON when trimming happens, so unknown top-level fields such as safeguards should survive. optimizeNativeAnthropicTrailing only rewrites tool_result content. The Wave 1 ledger injection (src/ledger.js) is opt-in and only starts on cold turns, and it must not touch safeguards.
- Response: relay sends upstream bytes as they arrive, so safeguard_results and tool_use IDs should pass on the passthrough path.
- Response headers: responseHeaders in src/passthrough-claude.js returns only content-type, content-encoding, content-length, retry-after, retry-after-ms, x-should-retry, request-id, and anthropic-* headers. That covers the documented response headers. Keep it that way, and do not drop x-should-retry.
- Risk paths: the routed/offload path translates between providers, so a request carrying safeguards must never be offloaded to another provider or a non-Claude model. The loop guard returns a synthetic end_turn text response (src/loop-guard.js) instead of the upstream response. That is acceptable only because it contains no tool_use blocks, but it should be covered by a test so a future change does not synthesize tool calls without verdicts.
- Routed model aliases: if StingyRoute renames models, custom model names that contain an older model ID can break checks before v2.1.348.

Recommended Wave 2 item, small and high priority: an auto-mode passthrough conformance test that sends a request with anthropic-beta containing dangerous-tool-use-2026-09-03 and a safeguards field, with trimming on and off, and asserts byte-identical forwarding of those fields, unchanged tool_use IDs, and unchanged safeguard_results in both streamed and non-streamed responses. Add a dashboard indicator that counts requests carrying safeguards and responses carrying safeguard_results, so the user can see eligibility without reading logs.

---

## 2. Multi-agent and autonomous agent traffic patterns

### 2.1 Claude Code request identity headers

Source: https://code.claude.com/docs/en/llm-gateway-protocol#request-headers

Always available (gateway may consume):

| Header | Meaning |
| :- | :- |
| x-claude-code-session-id | Current Claude Code session. |
| x-claude-code-agent-id | Subagent that issued the request. Present only on requests from an agent spawned inside the session. Fresh per spawn. |
| x-claude-code-parent-agent-id | Agent that spawned the requesting agent, nested agents only. |

Teammates in agent teams reuse a stable name-based ID across reconnections. Agent IDs identify agents, not people.

Gateway hint headers, source https://code.claude.com/docs/en/llm-gateway-protocol#gateway-hint-headers:

- Requires v2.1.273 or later.
- Direct to Anthropic: sent by default. Custom base URL: off by default, because a proxy that rejects unknown headers would fail the request. Enable with CLAUDE_CODE_GATEWAY_HINT_HEADERS=1. Setting it to 0 stops them everywhere.
- Values are fixed vocabularies, tool names, durations, and a random prompt ID. Never prompt text.

| Hint header | Values and use |
| :- | :- |
| x-claude-code-request-class | main, subagent, workflow, compaction, auxiliary (titles, classifiers, summaries). Sent on every request when enabled. |
| x-claude-code-agent-type | Explore, Plan, general-purpose, custom, teammate, fork. Only on a subagent's own turns. |
| x-claude-code-compaction | auto, manual, reactive. Only on the summarizing request. |
| x-claude-code-context-compacted | Once, on the first main request after compaction. Prefix before it is no longer used. |
| x-claude-code-prev-tool-durations | name=ms pairs, max 32 entries and 4 KB, percent-encoded names. |
| x-claude-code-prompt-id | UUID shared by all requests serving one user prompt, including subagents it started. v2.1.283 or later. |

Changelog notes: hint headers were added in earlier releases and opted in with CLAUDE_CODE_GATEWAY_HINT_HEADERS=1; v2.1.327 added x-claude-code-managed-settings-checksum; v2.1.347 changed teammates in tmux or iTerm2 panes to send request-class subagent instead of main. Source: https://code.claude.com/docs/en/changelog

Implication: Workload I should classify in this order: hint headers when present; otherwise x-claude-code-agent-id and x-claude-code-parent-agent-id to separate subagent lanes from the main lane; otherwise body heuristics already used for cache lanes. Offer the wrapper command stingyroute claude a way to set CLAUDE_CODE_GATEWAY_HINT_HEADERS=1 for the child process only, and document it. Do not require it.

### 2.2 Subagents, forks, teams, workflows

- A subagent starts its own conversation with its own system prompt and tools. Its first request does not read the parent's cache. Subagents, workflows, in-process teammates, forks, compaction and session titles fall in the "everything else" TTL bucket, five minutes by default even on a subscription. Source: https://code.claude.com/docs/en/prompt-caching#subagents-and-the-cache and #which-ttl-each-request-gets
- A fork inherits the parent's system prompt, tools and history exactly, so its first request reads the parent's cache.
- Workflow fan-outs: agents with the same model, effort, agent type, tools, output schema and working directory share a prefix. Claude Code holds all but the first for up to CLAUDE_CODE_WORKFLOW_PREFIX_STAGGER_MS (default 5000) so siblings read the first agent's cached prefix. Up to 16 concurrent workflow agents by default. Source: https://code.claude.com/docs/en/workflows#prompt-caching-in-a-fan-out
- Parallel sessions in the same directory build matching prefixes and can read each other's cache. Source: https://code.claude.com/docs/en/prompt-caching#cache-scope
- Concurrent subagent limit from v2.1.349: 64 on machines with more than 4 GB, 32 otherwise. Workflow agents and teammates do not count. Source: https://code.claude.com/docs/en/sub-agents#concurrent-subagent-limit
- Nested subagents go up to three layers below the main conversation by default.
- Built-in Explore uses the parent model, except that under a Fable parent it runs on Opus when connected through a subscription, Console account, or ANTHROPIC_BASE_URL gateway. A user subagent named Explore with model: haiku runs exploration cheaper. CLAUDE_CODE_SUBAGENT_MODEL plus CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1 forces one model on every subagent, teammate and workflow agent (v2.1.257 or later), except forks. Source: https://code.claude.com/docs/en/sub-agents#built-in-subagents
- Agent teams: each teammate has its own context window and token use scales with active teammates. In-process teammates get the five-minute bucket. Source: https://code.claude.com/docs/en/agent-teams#token-usage
- Auto mode reviews subagent work at spawn, during each action, and on the final report. Source: https://code.claude.com/docs/en/permission-modes#how-auto-mode-evaluates-actions

Implication for Workload I: the cache-safe place to change a subagent's model is the client configuration (subagent model: haiku, or the force variables), because the subagent then builds its own cache on that model from its first request. A gateway-side model rewrite of a subagent lane is also cache-safe only if it is pinned for the whole life of that agent lane, never switched mid-lane, and never applied to a fork, which shares the parent's prefix. Prefer recommending client-side model selection on subscription passthrough, and allow gateway-side offload only on API-key routing where StingyRoute already owns model choice.

### 2.3 Scheduled, goal, and heartbeat traffic

- Claude Code /loop and CronCreate: scheduled prompts fire between turns. A */5 schedule starts 4 minutes 45 seconds after the previous run, explicitly so it lands before a five-minute prompt cache expires. Other recurring tasks start late by jitter. Source: https://code.claude.com/docs/en/scheduled-tasks#jitter
- Claude Code /goal: after each turn a small fast model evaluates the condition. Evaluation tokens are billed in addition to main-turn spend. The evaluator model follows ANTHROPIC_DEFAULT_HAIKU_MODEL. Source: https://code.claude.com/docs/en/goal#evaluation-model-and-cost
- OpenClaw: periodic check-ins are automation jobs. The default Proactive check runs every 30 minutes in the agent's main conversation and waits until idle. Jobs can run in main, isolated (cron:jobId), current, or custom sessions. Isolated jobs run a fresh agent turn each time. Jobs support a per-job model override and fallbacks. Source: https://github.com/openclaw/openclaw/blob/main/docs/gateway/heartbeat.md and https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/payloads.md

Implication: a 30-minute heartbeat in a main conversation arrives after the cache expired, so it is a cold turn. That is exactly where the Wave 1 cold-turn ledger injection is allowed, and where keep-warm would be wasteful. StingyRoute can detect likely scheduled wakes as requests on an existing session after an idle gap longer than the TTL, and report them separately. Do not offload a main-conversation heartbeat to another model, because the next user turn would then continue on a different model or rebuild the cache.

### 2.4 Codex CLI and OpenAI agent traffic

Source: https://github.com/openai/codex/blob/main/codex-rs/core/src/client.rs and https://github.com/openai/codex/blob/main/codex-rs/core/src/responses_metadata.rs

- Headers seen in source: x-codex-installation-id, x-codex-routing-hint, x-codex-turn-state, x-codex-parent-thread-id, x-codex-window-id, x-openai-subagent, x-openai-memgen-request.
- x-openai-subagent values: review, compact, memory_consolidation, collab_spawn, or a custom label. Internal sources also set it.
- Request kinds in turn metadata: turn, prewarm, compaction, memory.
- x-codex-turn-state is a sticky-routing token received on turn start and replayed unchanged for all requests within the same turn. A proxy must pass it through in both directions.
- prompt_cache_key is session-derived. Internal sessions with a parent thread use "{source}:{parent_thread_id}". Codex treats changes to model, tools, tool_choice, reasoning, prompt_cache_key, prompt_cache_options and text as breaking incremental WebSocket reuse.
- Custom providers are configured with model_providers.<id>.base_url, wire_api = "responses", and optional http_headers. Source: https://developers.openai.com/codex/config-advanced

Implication: Workload I can classify Codex auxiliary traffic (compact, memory_consolidation, review) from x-openai-subagent without new client headers. Preserve x-codex-turn-state end to end, including on WebSocket relays planned in Workload J.

### 2.5 Turn-0 MCP tool schema bloat

- Anthropic tool search: a typical multiserver setup can consume about 55k tokens in definitions. Tool search typically reduces this by over 85 percent. Deferred tools are still sent in full in the tools array; the API excludes them from the system-prompt prefix and appends tool_reference blocks inline when discovered. A deferred tool cannot carry cache_control. Source: https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool
- Deferred tools are not in the system-prompt prefix, so discovering them preserves prompt caching. Source: https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-use-with-prompt-caching
- Claude Code: tool search is on by default and MCP tools are deferred. Server instructions and upfront tool descriptions are cut at 4,096 characters; descriptions loaded through tool search at 16,384. A tool can request upfront loading with _meta "anthropic/alwaysLoad": true. A server can be exempted with alwaysLoad: true. Source: https://code.claude.com/docs/en/mcp#scale-with-mcp-tool-search
- With deferred tools, Claude Code keeps the tool list from the first request for the whole conversation, so MCP servers connecting mid-session do not disturb the cache. With upfront tools, adding a definition invalidates the cache. Source: https://code.claude.com/docs/en/prompt-caching#connecting-or-removing-an-mcp-server
- Gemini 4 also supports defer_loading, sorts deferred tools alphabetically, and appends retrieved schemas inline. Source: https://ai.google.dev/gemini-api/docs/caching

Implication: StingyRoute should not prune or reorder tools. It should verify that defer_loading, tool_reference, and the tool-search beta pass through on passthrough and routed paths, and show in the Turn-0 Prefix Tax view whether tool search was active (presence of defer_loading) or whether a retry without tool search inflated the prefix. For stingyroute mcp itself, keep the tool list tiny and do not set anthropic/alwaysLoad unless measurement shows the retrieval tool is needed on most turns. If tool search is off, every stingyroute tool loads upfront, so each extra tool costs prefix tokens.

### 2.6 Retrieve-by-handle MCP server (Workload H)

Current MCP spec: 2026-07-28. Source: https://modelcontextprotocol.io/specification/versioning

- stdio: client launches the server as a subprocess; newline-delimited JSON-RPC; messages must not contain embedded newlines; the server must not write anything but valid MCP messages to stdout; servers should exit promptly when stdin closes. Source: https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio
- Streamable HTTP: single endpoint accepting POST; revision 2026-07-28 removed the GET stream and protocol-level sessions; servers must validate Origin, should bind only to localhost, and should authenticate. Source: https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
- Backward compatibility: modern clients probe with server/discover; legacy clients use the initialize handshake. A local server should keep answering initialize for 2025-11-25 and 2025-03-26 clients. Source: stdio page above.
- Tool execution errors should be returned with isError: true and actionable text so the model can self-correct. Source: https://modelcontextprotocol.io/specification/2026-07-28/server/tools#tool-results
- Claude Code supports stdio and HTTP (streamable-http alias), SSE deprecated. Source: https://code.claude.com/docs/en/mcp
- Claude Code MCP output: warning above 10,000 tokens; default maximum 25,000 tokens; text results longer than 50,000 characters are saved to a file and replaced by a path message. Source: https://code.claude.com/docs/en/mcp (output limits section)
- Claude Code can repeat a pending call if the tool sets readOnlyHint or idempotentHint. readOnlyHint also lets calls run in parallel with other read-only calls. Source: https://code.claude.com/docs/en/mcp#mark-tools-that-are-safe-to-call-twice

Existing StingyRoute state on feat/phase-2-wave1 at cdc5c18: stingyroute mcp already exists as a stdio server, supports protocol versions 2026-07-28, 2025-11-25 and 2025-03-26, and already exposes read_blob with id (16 hex chars), offset and limit in characters, default limit 4000. Blob retention is 200 files, 50 MB, 7 days. Spill markers look like "blob:<id>".

Recommendation: stdio is the right transport for Workload H. It needs no port, no Origin checks, and works the same on Windows, macOS and Linux. Streamable HTTP only helps remote or shared daemons and adds local-server security duties.

Tool design so agents use it without wasting turns:

1. Extend read_blob rather than adding several overlapping tools. One tool with a mode keeps the upfront schema small. Parameters: id, mode (lines, chars, json_path, search), start_line, end_line, offset, limit, json_path, query, max_matches.
2. Accept the handle exactly as it appears in the transcript (blob:0123abcd4567ef89) as well as the bare id, so the agent copies the marker verbatim.
3. Put the recovery instruction in the spill marker itself, for example "[truncated; blob:ID; read_blob id=blob:ID mode=lines start_line=1 end_line=80]". The marker is written once at spill time, so it stays byte-identical later.
4. Return line numbers with each line in lines and search modes, plus total line count and a next cursor, so the agent can page without guessing.
5. Bound each response well under 10,000 tokens and under 50,000 characters, for example a default of about 8,000 characters, and say when output was cut.
6. Mark the tool readOnlyHint: true.
7. Errors such as unknown handle, expired handle, bad range, or invalid JSON path return isError: true with the valid ranges or a hint, not a protocol error.
8. Keep strict handle validation already present: 16 hex chars, no symlink, realpath inside the blob directory.
9. JSON path slicing should use a small built-in parser, not a dependency. Support dotted keys and array indexes only, and reject anything else.

### 2.7 Spend caps, 429 cascades, credential pools, runaway loops

- Claude Code retries transient failures up to 10 times by default (CLAUDE_CODE_MAX_RETRIES, capped at 15). It retries temporary 429 throttles, but not a gateway spend-limit 429. Source: https://code.claude.com/docs/en/errors#automatic-retries
- A spend-limit 429 from Claude apps gateway is marked x-should-retry: false, so Claude Code shows it without retrying. Source: https://code.claude.com/docs/en/errors#spend-limit-reached
- retry-after must be integer seconds; above 60 stops retries outside the watchdog. Source: https://code.claude.com/docs/en/llm-gateway-protocol#response-headers
- CLAUDE_CODE_RETRY_WATCHDOG=1 keeps retrying 429 and 529 for unattended sessions. Source: https://code.claude.com/docs/en/env-vars
- Fan-out multiplies retries: 16 workflow agents or up to 64 subagents can each retry, so one upstream 429 can become a burst.

Recommendations:

1. Per-agent and per-session budgets keyed by x-claude-code-session-id plus x-claude-code-agent-id (Claude Code) and session/thread metadata or x-codex-parent-thread-id (Codex). Enforce in addition to the existing daily cap.
2. When a budget is hit, return 429 with x-should-retry: false and a clear message. Do not return a retryable 429 or 529, which would start retry storms, especially with the watchdog.
3. On upstream 429 or 529, pass status, body, retry-after and x-should-retry through unchanged. Optionally add a short per-credential cooldown so parallel agents pinned to that credential wait instead of each hitting the limit. Never move a warm session to another credential mid-session.
4. Runaway loop breaker: extend the existing loop guard and compaction-livelock breaker with per-agent counters (same tool call repeated, consecutive errors, requests per minute per agent). Trip only the offending agent lane. For a hard stop, prefer returning an error the client will not retry, or a text response with no tool calls, and record it on the dashboard.
5. Session-pinned credential pools (Workload J): pin by session id at first request, cool down a credential for about 60 seconds on 401, 403, 429 or 5xx, and only choose a different credential for a new session or after the pinned session's cache is cold. Unpinned round-robin is anti-pattern 2.

### 2.8 Agent-agnostic role conventions

No cross-vendor standard role header was found in the primary sources reviewed. What exists:

- Claude Code: request-class and agent-type hints (opt-in behind gateways), agent-id headers (always).
- Codex: x-openai-subagent and request kind metadata.
- OpenRouter: session_id body field or x-session-id header for sticky routing, max 256 characters. Source: https://openrouter.ai/docs/features/prompt-caching#using-session_id-for-sticky-sessions

A custom x-stingyroute-role header is fine as an opt-in for custom loops that control their own HTTP headers, but it should be a fallback after the native headers, and StingyRoute must strip its own x-stingy-* headers before forwarding (feat/phase-2-wave1 already strips x-stingy- and x-stingyroute- request headers in src/passthrough-common.js).

---

## 3. Cross-provider prompt caching and output-token economics for agents

### 3.1 Anthropic

Source: https://platform.claude.com/docs/en/build-with-claude/prompt-caching

- Prefix order is tools, system, messages. Default TTL 5 minutes, measured from the start of the request that writes or reads the entry. 1-hour TTL via cache_control ttl "1h".
- Up to 4 explicit breakpoints. Writes happen only at breakpoints. Lookback checks at most 20 positions per breakpoint.
- Breakpoints add no cost by themselves. 5-minute writes are 1.25x base input, 1-hour writes 2x. Cache reads are 0.1x on most models, 0.05x on Opus 5.5/5.6 and Sonnet 5.5/5.6, and 0.025x on Fable 5.1/5.2.
- Output tokens cost about 5x base input on the listed models (for example Sonnet 5.6 input $2, output $10 per MTok). Relative to cache reads, output is about 50x at the 0.1x read rate, 100x at 0.05x, and 200x at 0.025x. Output control matters more on the newer models.
- Changing tool definitions invalidates everything. Changing tool_choice or images invalidates messages. Thinking configuration and effort can invalidate caches depending on model.
- Automatic caching: top-level cache_control places the breakpoint on the last cacheable block.
- Pre-warming: max_tokens: 0 writes the cache at explicit breakpoints with no output. It is rejected with stream: true, extended thinking enabled, structured outputs, or tool_choice tool/any. A cache entry is available only after the first response starts, so parallel requests should wait for the first response.
- Cache hits are not deducted against rate limits (1-hour cache section).
- System prompt split: put the breakpoint at the end of the static prefix, not on a block that changes every request, or the lookback finds nothing.

Claude Code specifics, source https://code.claude.com/docs/en/prompt-caching:

- Subscription main conversation gets a one-hour TTL within plan usage; everything else gets five minutes. API key and cloud default to five minutes. Controls: promptCacheTtl and subagentPromptCacheTtl, or CLAUDE_CODE_PROMPT_CACHE_TTL and CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL.
- Through an ANTHROPIC_BASE_URL gateway, part of the one-hour request travels in anthropic-beta (extended-cache-ttl), which must be forwarded.
- Model switches always start a fresh cache. Effort changes keep the cache on newer models for API key and subscription.

System-prompt split caching (Workload J) is viable only if StingyRoute adds a breakpoint on the last static system block without reordering blocks, keeps the attribution block first, stays within 4 breakpoints including those Claude Code already set, and applies the same placement on every turn of the session. On subscription passthrough, changing cache markers changes what Anthropic caches but not the content; still, do it deterministically.

### 3.2 OpenAI Responses API

Source: https://developers.openai.com/api/docs/guides/prompt-caching

- GPT-5.6 and later: minimum cacheable length 1,024 tokens. Implicit and explicit breakpoints (prompt_cache_breakpoint mode explicit, prompt_cache_options.mode). Up to four cache writes per request.
- GPT-5.6 and later writes cost 1.25x for the default 30-minute minimum lifetime, or 2.5x for 12h in the Responses API. Reads cost 0.1x on most of these models, 0.05x on some GPT-6 models.
- Top-level instructions cannot hold an explicit breakpoint. On GPT-6.2 and later, top-level instructions are appended after input and billed uncached every request; reusable instructions belong in a developer message at the start of input.
- prompt_cache_key: on models before GPT-5.6, use a stable key and aim for about 15 requests per minute per key. On GPT-5.6 and later, routing is automatic and the key is optional for separate accounting.
- Older models use prompt_cache_retention in_memory or 24h.
- Codex sends its own session-derived prompt_cache_key, so StingyRoute should not overwrite a client-supplied key.

### 3.3 Google Gemini

Source: https://ai.google.dev/gemini-api/docs/caching

- Gemini 4 supports implicit caching only. Minimum 4,096 input tokens. Cached input costs 95 percent less on Gemini 4.
- Starting January 12, 2027, cache writes on Gemini 4 cost 1.25x base input, with a default minimum 5-minute TTL for the read discount.
- Prefix order puts thinking_level first, then tools, then system_instruction, then history. Changing thinking_level busts the whole cache. Deferred tools are sorted by name.
- On Gemini 4 every request recomputes a trailing 2,050-token window unless the new turn adds at least 2,050 tokens.
- Stateless mode requires replaying thought and tool signatures unchanged.

### 3.4 OpenRouter

Source: https://openrouter.ai/docs/features/prompt-caching

- Provider sticky routing keeps later requests on the provider that cached the prompt. Sticky sessions expire after 60 minutes of inactivity.
- session_id in the body or x-session-id header becomes the sticky key. With session_id, stickiness starts on any successful request. Without it, OpenRouter falls back to prompt_cache_key, and stickiness starts only after a cache hit.
- Sticky routing is not used when provider.order is set manually.
- Cancelled streams usually lose the cache discount because usage arrives at the end.

Recommendation: when routing to OpenRouter, set session_id (or x-session-id) from the agent session id if the client did not set one, and never rotate it within a session.

Current code on feat/phase-2-wave1: src/cache-boosters.js already sets session_id to sr- plus the conversation key when the client did not send one and the openrouterSessionPin booster is on. Wave 2 should verify that key stays stable per agent session (it hashes the client session id plus the opening user message) and never overwrites a client-supplied session_id, rather than building it again. This is a small, zero-dependency change with direct cache benefit for multi-agent fan-out.

### 3.5 Output-token control without busting caches

- Output limits and response shaping must not change earlier request bytes. Changing max_tokens does not appear in the Anthropic invalidation table, but changing thinking or effort can.
- Do not inject terse-output instructions mid-session (anti-pattern 11). If a verbosity instruction is wanted, it must be present from the first request of a session or lane.
- Wave 1 output-waste tracking is the measurement base. Wave 2 can add per-agent output share and flag agents whose output tokens dominate, without changing requests.
- Cheap digests (Workload G) reduce later input, but the digest call itself costs output tokens on the cheap model. Only digest when the saved main-model input exceeds the digest cost plus any later retrieval calls.

---

## 4. Agent-gateway anti-patterns and Wave 2 plus Wave 3 recommendations

### 4.1 Additional anti-patterns for agent gateways

These add to the 12 existing anti-patterns.

1. Stripping or rewriting anthropic-beta, safeguards, safeguard_results, tool_use IDs, stop_reason casing, or error bodies. Breaks auto mode server checks and Claude Code recovery retries.
2. Offloading a request that carries safeguards, or a fallback classifier request marked fallback_check, to another provider or a non-Claude model. The review cannot come back.
3. Assuming gateway hint headers are present behind ANTHROPIC_BASE_URL. They are off by default.
4. Returning retryable 429 or 529 for a StingyRoute budget stop. Clients retry up to 10 times, and unattended watchdog sessions keep retrying.
5. Buffering streams or dropping SSE pings. Causes stalls and idle timeouts, and cut responses cause no-verdict denials.
6. Gateway-side tool pruning, reordering, or description edits mid-session. Invalidates the whole cache, and tool search already defers MCP tools.
7. Switching a subagent lane's model mid-lane, or rewriting a fork's model. Forks share the parent's prefix.
8. Moving a warm session to another credential, provider, or OpenRouter endpoint after a 429.
9. Overwriting a client prompt_cache_key or session_id.
10. Adding many MCP retrieval tools that load upfront when tool search is off.
11. Semantic response caching for agent turns (already anti-pattern 10).
12. Digesting code the agent must edit, diffs, images, or PDFs. Digests lose exact identifiers.

### 4.2 Wave 2 proposal

| Priority | Item | Why | Fits zero-dependency Node ESM |
| :- | :- | :- | :- |
| 1 | Auto-mode passthrough conformance: forward anthropic-beta, safeguards, safeguard_results, tool_use IDs, stop_reason, error bodies, x-should-retry, retry-after, ping events. Add tests and a dashboard eligibility counter. | Hard deadline February 16, 2027. Blocks unattended agents if broken. | Yes |
| 2 | Workload H: extend existing stingyroute mcp read_blob with line ranges, JSON path, keyword search, verbatim handle, bounded output, readOnlyHint. Keep stdio. | Makes G digests and existing truncation lossless. | Yes, with a small built-in JSON path parser |
| 3 | Per-agent and per-session budgets, per-agent loop breaker, budget stops as 429 with x-should-retry: false. Dashboard per agent and per model. | One runaway subagent can burn the daily cap or subscription window. | Yes |
| 4 | Workload I: classify with hint headers when present, else agent-id headers, else Codex x-openai-subagent. Offload only API-key auxiliary and read-only explorer lanes, pinned per lane, never safeguards or fallback_check requests, never forks. Wrapper option to set CLAUDE_CODE_GATEWAY_HINT_HEADERS=1. | Auxiliary and explorer traffic is the safe offload target. | Yes |
| 5 | Workload G: opt-in hook-time digests for whole-file reads over 350 lines and fetched pages over 4,000 tokens, raw text in spillBlob, marker includes read_blob hint. Skip when the file is about to be edited if that can be detected; otherwise document the risk. | Reduces repeated large inputs. | Yes |
| 6 | OpenRouter session_id stickiness from the agent session id. | Keeps provider cache warm across turns. | Yes |

### 4.3 Wave 3 proposal

| Priority | Item | Notes |
| :- | :- | :- |
| 1 | Session-pinned credential pools with cooldowns | Workload J. Pin by session, never rotate warm sessions. |
| 2 | System-prompt split caching | Only with deterministic breakpoint placement and attribution block kept first. |
| 3 | Backward-only cross-message line dedup | Must be deterministic per tool result so later turns resend identical bytes. |
| 4 | npm run bench with agent fixtures | Include multi-agent fixtures: subagent lanes, workflow fan-out, compaction, scheduled wakes, safeguards requests. Assert byte-identical passthrough of safeguards fields. |
| 5 | Codex WebSocket relay | Must relay x-codex-turn-state and incremental payloads unchanged. |
| 6 | Scheduled and heartbeat traffic view | Label cold wakes after idle gaps; allow ledger injection only there. |
| 7 | Cold-turn recompaction | Lower priority, only after cache expiry. |

### 4.4 What does not fit the constraints

- Embedding an MCP SDK or HTTP framework: not needed; stdio JSON-RPC is small.
- Semantic or embedding retrieval for handles: adds dependencies and nondeterminism. Keyword and line slicing are enough.
- Provider-side batch APIs for agent turns: latency and semantics differ from interactive tool loops. Not recommended for live agents.
- Any response rewriting that normalizes fields.

---

## 5. Source list

- https://code.claude.com/docs/en/auto-mode-classifier-billing
- https://code.claude.com/docs/en/llm-gateway
- https://code.claude.com/docs/en/llm-gateway-protocol
- https://code.claude.com/docs/en/permission-modes
- https://code.claude.com/docs/en/prompt-caching
- https://code.claude.com/docs/en/sub-agents
- https://code.claude.com/docs/en/agent-teams
- https://code.claude.com/docs/en/workflows
- https://code.claude.com/docs/en/mcp
- https://code.claude.com/docs/en/hooks
- https://code.claude.com/docs/en/errors
- https://code.claude.com/docs/en/env-vars
- https://code.claude.com/docs/en/scheduled-tasks
- https://code.claude.com/docs/en/goal
- https://code.claude.com/docs/en/costs
- https://code.claude.com/docs/en/changelog
- https://platform.claude.com/docs/en/build-with-claude/prompt-caching
- https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool
- https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-use-with-prompt-caching
- https://modelcontextprotocol.io/specification/versioning
- https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio
- https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
- https://modelcontextprotocol.io/specification/2026-07-28/server/tools
- https://developers.openai.com/api/docs/guides/prompt-caching
- https://developers.openai.com/codex/config-advanced
- https://github.com/openai/codex/blob/main/codex-rs/core/src/client.rs
- https://github.com/openai/codex/blob/main/codex-rs/core/src/responses_metadata.rs
- https://ai.google.dev/gemini-api/docs/caching
- https://openrouter.ai/docs/features/prompt-caching
- https://github.com/openclaw/openclaw/blob/main/docs/gateway/heartbeat.md
- https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/payloads.md
