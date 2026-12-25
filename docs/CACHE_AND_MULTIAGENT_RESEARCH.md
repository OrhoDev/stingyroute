# StingyRoute: Prompt Caching & Multi-Agent Research Reference

Verified primary-source engineering notes (December 2026) for StingyRoute contributors and coding agents.

## 1. Anthropic / Claude Code (Primary Sources)

### Official Gateway Headers
Source: https://code.claude.com/docs/en/llm-gateway-protocol
- Always sent on requests:
  - `x-claude-code-session-id`: identifies one Claude Code session.
  - `x-claude-code-agent-id`: sent on requests from agents spawned inside a session (fresh per subagent; stable name-based ID for Agent Team teammates across reconnections).
  - `x-claude-code-parent-agent-id`: nested agents only.
- Sent when `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` (Claude Code >= v2.1.273; `prompt-id` >= v2.1.283):
  - `x-claude-code-request-class`: `main`, `subagent`, `workflow`, `compaction`, or `auxiliary`.
  - `x-claude-code-agent-type`: `Explore`, `Plan`, `general-purpose`, `custom`, `teammate`, or `fork`.
  - `x-claude-code-prompt-id`: groups turns belonging to the same prompt/subagent task.
  - `x-claude-code-compaction`, `x-claude-code-context-compacted`, `x-claude-code-prev-tool-durations`.
- Changelog v2.1.347: teammates in tmux/iTerm2 panes send `x-claude-code-request-class: subagent`.
- No official header identifies a Claude Project, Project thread, or git worktree name.

### What a Local Proxy Can and Cannot Intercept
Sources:
- https://code.claude.com/docs/en/claude-projects
- https://code.claude.com/docs/en/remote-control
- https://code.claude.com/docs/en/errors#remote-control-requires-the-anthropic-api
- https://code.claude.com/docs/en/llm-gateway#subscriptions-and-gateways
- **Cannot intercept:**
  - Claude Projects cloud coordinator and cloud threads (run in Anthropic cloud sandboxes).
  - Local Project threads via `claude remote-control`: since v2.1.196, Remote Control explicitly disables itself if `ANTHROPIC_BASE_URL` points anywhere other than `api.anthropic.com` (even with a claude.ai login or in `settings.json`). Never build a `stingyroute remote-control` wrapper or recommend setting `ANTHROPIC_BASE_URL` for Remote Control.
- **Can intercept (ToS-clean subscription passthrough):**
  - Ordinary local Claude Code CLI (`claude`), Agent Teams (`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`, ~7x standard session token burn in plan mode per https://code.claude.com/docs/en/costs#agent-team-token-costs), Dynamic Workflows (https://code.claude.com/docs/en/workflows), and local subagents.
  - Forward `Authorization` and OAuth capabilities in `anthropic-beta` untouched; forward `anthropic-ratelimit-unified-*` response headers untouched.

### Claude Prompt Caching Rules
Sources:
- https://platform.claude.com/docs/en/build-with-claude/prompt-caching
- https://code.claude.com/docs/en/prompt-caching#which-ttl-each-request-gets
- **Top-level automatic caching:** Anthropic supports a single top-level `"cache_control": { "type": "ephemeral" }` on `/v1/messages`, automatically placing the breakpoint on the last cacheable block without hitting the 4-breakpoint `HTTP 400` limit. Safe to inject on API-key / non-Claude-Code requests that have NO existing `cache_control` and >= 1,024 estimated input tokens.
- **Never flip TTL mid-session:** Switching from 5m to 1h mid-conversation forces a full cache rewrite at 2x cost.
- **TTL defaults on subscriptions:** Main conversation gets 1h TTL; subagents, workflows, in-process teammates, forks, compaction, and session titles default to **5 minutes** unless `subagentPromptCacheTtl: "1h"` or `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL=1h` is set.
- **Parallel cold starts:** A cache entry becomes readable only after the first response starts. Claude Code already staggers Dynamic Workflow fan-outs (`CLAUDE_CODE_WORKFLOW_PREFIX_STAGGER_MS`, default 5000ms), so proxies should NOT double-hold workflow fan-outs.
- **Pricing cliffs:** Haiku 5.5 jumps 5x above 100k tokens; Claude auto-compaction pressure increases sharply as Turn-0 prefix grows.

## 2. OpenAI / GPT-6.2+ & Codex CLI (Primary Sources)

### Prompt Caching & GPT-6.2+ Rules
Source: https://developers.openai.com/api/docs/guides/prompt-caching/
- **GPT-6.2+ `instructions` gotcha:** On `gpt-6.2*` and `gpt-6.3*` models on `/v1/responses`, top-level `instructions` is appended *after* `input` and billed uncached on every turn. Promoting reusable `instructions` into the first `{ role: "developer", content: instructions }` message in `input` enables ~95%-off caching.
- **Cache routing & `prompt_cache_key`:** OpenAI routes caches using a hash of the first ~256 tokens combined with `prompt_cache_key`. Injecting a deterministic `prompt_cache_key` per conversation (when absent) improves cache hit rate.
- **15 req/min overflow cliff:** Exceeding ~15 requests/minute on the same prefix + `prompt_cache_key` overflows to additional machines and drops cache hits (especially relevant for parallel Codex subagents). Surface a warning when a key approaches/exceeds 15 rpm.
- **Extended retention:** `prompt_cache_retention` keeps cached prefixes active up to 24 hours (vs 5-10 min in-memory default) on supported models.
- **Pricing cliff:** GPT-6.2 Sol doubles above 272k context tokens.

### Codex CLI Multi-Agent & Proxy Rules
Sources:
- https://developers.openai.com/codex/subagents
- https://developers.openai.com/codex/config-reference
- https://developers.openai.com/codex/cloud/environments
- Local Codex CLI supports parallel Subagents by default and routes through StingyRoute via user-level `~/.codex/config.toml` (`chatgpt_base_url` / `openai_base_url`; repo-local `.codex/config.toml` ignores base URL overrides for security).
- Codex Web cloud containers never hit localhost.
- Since Dec 14, 2026, ChatGPT and Codex share one unified usage allowance on Plus (5-hour + weekly caps), Pro (weekly cap), and Business.
- OpenAI does not document `x-claude-code-*` style subagent hint headers for Codex; group Codex traffic by conversation / `prompt_cache_key`.

## 3. OpenRouter & Multi-Provider Rules
- **OpenRouter sticky-provider pinning:** OpenRouter's default sticky routing hashes the first system + first user message, and setting `provider.order` disables sticky routing, causing requests to bounce between upstream providers with low cache hits. Attach a deterministic `session_id` per conversation on OpenRouter requests (and omit `provider.order` unless explicitly configured) to keep turns pinned to one upstream provider.
- **Canonical tool-order stabilization:** Deterministically sorting `tools` by tool name from turn 0 prevents MCP reconnects or dynamic tool ordering from invalidating prompt caches across Anthropic, OpenAI, OpenRouter, DeepSeek (up to 98% cached discount), and Gemini (90% cached discount).
- **Turn-0 Prefix Tax (observe only, never strip mid-session):** MCP tool schemas, enabled plugin agent catalogs, preloaded skills, and oversized `CLAUDE.md`/`AGENTS.md` files inflate every turn without busting caches, and multiply across concurrent local sessions/teammates. Measure and surface them; never mutate them mid-session.
