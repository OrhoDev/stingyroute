# StingyRoute: Official Provider, Protocol & Harness Reference (Dec 2026)

Every adapter, billing path, MCP RPC, and hook contract MUST follow these verified specs.

When updating code, check the linked official doc or `llms.txt` first. Do not guess schemas.

---

## AI-Agent Doc Indexes `llms.txt`)

- Google AI Studio / Gemini: [https://aistudio.google.com/llms.txt](https://aistudio.google.com/llms.txt) (full: [https://aistudio.google.com/llms-full.txt](https://aistudio.google.com/llms-full.txt))

- Gemini Docs MCP: [https://gemini-api-docs-mcp.dev](https://gemini-api-docs-mcp.dev)

- Model Context Protocol (MCP): [https://modelcontextprotocol.io/llms.txt](https://modelcontextprotocol.io/llms.txt)

---

## 1. LLM Providers

### OpenRouter

- Docs: [https://openrouter.ai/docs](https://openrouter.ai/docs) | Prompt caching: [https://openrouter.ai/docs/features/prompt-caching](https://openrouter.ai/docs/features/prompt-caching)

- Base URL: `https://openrouter.ai/api/v1` | Catalog: `GET /api/v1/models` | Free router: `openrouter/free`

- **Free limits:** 50 RPD default, **1,000 RPD** after buying 10 credits.

- **Sticky routing (Dec 22, 2026):** Send `session_id` (body, takes precedence) or `x-session-id` (header, max 256 chars) for Turn-1 sticky routing.

- **Response caching:** `X-OpenRouter-Cache: true` caches identical 200 OK responses (streaming + tool calls) at `$0`.

- **Usage & billing:** `usage.cost` (exact USD) + cached + reasoning tokens are ALWAYS returned automatically `stream_options: { include_usage: true }` and `usage: { include: true }` are deprecated). Do NOT add `usage.cost_details.`* on top of `usage.cost`.

  - Fallback when `usage.cost` missing: `GET /api/v1/generation?id=<gen-id>` `data.total_cost`, check `is_byok`).

  - Balance: `GET /api/v1/credits` `total_credits - total_usage`). Do NOT use `GET /api/v1/key` as a per-request meter (it lags).

  - Do NOT force `provider.sort: "price"` (default router optimizes effective price including measured cache hits).

### Google AI Studio / Gemini API

- Docs: [https://aistudio.google.com/docs](https://aistudio.google.com/docs) `ai.google.dev/gemini-api/docs` redirects here)

- OpenAI-compat: `https://generativelanguage.googleapis.com/v1beta/openai`

- Native: `https://generativelanguage.googleapis.com/v1beta` `x-goog-api-key`)

- **Free limits & privacy:** Per Google Cloud project (shown in AI Studio), resets **midnight Pacific** `resetUtcHour: 8` PST / `7` PDT). Free tier **may train on prompts** `mayLogOrTrain: true`).

- **Gemini 3.x `thought_signature` quirk:**

  - Single call: echoes `tool_calls[].extra_content.google.thought_signature`.

  - Parallel calls: ONLY the **first** `functionCall` carries a signature; leave siblings unsigned, and **NEVER interleave** `FC1, FR1, FC2, FR2` (must group `FC1+sig, FC2, FR1, FR2`, else HTTP 400).

  - Missing/cross-provider history: use `"skip_thought_signature_validator"` `""` and `{"google":{}}` return 400).

  - OpenAI-compat quirk: can emit whole tool call in one chunk and `finish_reason` in the next (or `"stop"` after `tool_calls` -> normalize to `"tool_calls"`).

### Vaaya

- Docs: [https://vaaya.ai/free-llm-api](https://vaaya.ai/free-llm-api)

- Base URL: `https://vaaya.ai/api/llm/v1` (NOT `api.vaaya.ai`)

- **Free limits:** **200,000 TPD / 30 RPM** shared across free models, resets **midnight IST `resetUtcHour: 18.5`)**, **512 KB** max body, **8,192** max output tokens. Requires 90-day-old GitHub account (or $1/₹99 deposit).

- **Privacy:** Prompts are **NEVER** used for training or retained `mayLogOrTrain: false`).

- **Free models (Dec 2026):** `deepseek/deepseek-v4.1-flash:free` (1M ctx; default alias `vaaya/free`; old `v4-flash:free` aliases to V4.1), `openai/gpt-oss-120b:free` (131K), `google/gemma-4-26b-a4b-it:free` (262K, **vision**), `openai/gpt-oss-20b:free` (131K).

### Groq

- OpenAI compat: [https://console.groq.com/docs/openai](https://console.groq.com/docs/openai) | Rate limits: [https://console.groq.com/docs/rate-limits](https://console.groq.com/docs/rate-limits)

- Base URL: `https://api.groq.com/openai/v1`

- **Free limits `openai/gpt-oss-120b` & `openai/gpt-oss-20b`):** *`10 RPM`, `100 RPD`, `8K TPM`, `200K TPD`** (org-level; cached tokens don't count toward limits).

- **HTTP 400 triggers:** `logprobs`, `logit_bias`, `top_logprobs`, `messages[].name`, or `n !== 1`.

- **Quirk:** `temperature: 0` is converted internally to `1e-8`.

### DeepSeek

- Docs: [https://api-docs.deepseek.com](https://api-docs.deepseek.com) | Base URL: `https://api.deepseek.com`

- Models: `deepseek-flash`, `deepseek-v4-pro`.

- **Usage fields:** `prompt_cache_hit_tokens` (equals `prompt_tokens_details.cached_tokens`), `prompt_cache_miss_tokens`, `reasoning_content` (nullable, thinking mode).

- **Quirk:** In JSON Output mode, unrecognizable non-JSON output is replaced with spaces `U+0020`) even on `finish_reason: "stop"`.

### Anthropic Messages API

- Docs: [https://platform.claude.com/docs/en/api/overview](https://platform.claude.com/docs/en/api/overview) | [https://platform.claude.com/docs/en/api/messages/create](https://platform.claude.com/docs/en/api/messages/create)

- Base URL: `https://api.anthropic.com` `x-api-key`, `anthropic-version: 2023-06-01`).

- **Billing quirk:** `input_tokens` = **ONLY tokens AFTER the last breakpoint** (excludes both `cache_creation_input_tokens` and `cache_read_input_tokens`).

- **Prompt caching multipliers & traps:** 5m write `1.25×`, 1h write `2×`, read `0.1×` (some models `0.025×`). Below model minimum -> silently skipped `0` write, `0` read, no error). Max **4 explicit block breakpoints** (4 + top-level auto = **400**). Mismatched TTL on last block = **400**. Reading a 5m entry refreshes its 5m TTL even if request sends `"ttl": "1h"`.

- **Claude Code API mode:** Requires BOTH `ANTHROPIC_BASE_URL` (no `/v1` suffix) AND `ANTHROPIC_AUTH_TOKEN`.

- **Claude Code subscription mode:** Set ONLY `ANTHROPIC_BASE_URL`. `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_API_KEY` would replace the Pro/Max login.

### Cache Bust X-Ray and subagent grouping (subscription passthrough)

- `cacheBusts` and `subagents` are part of the `/api/stats` payload. Both are held in memory and reset on restart.
- A turn is a bust when it reads at least 1,024 tokens and 20% less from cache than the previous turn of that conversation read plus wrote.
- Reasons, first match wins: `model_changed`, `tools_changed`, `system_changed`, `prefix_mutated`, `ttl_expired` (gap over 5m, or 1h when the request asks for `ttl: "1h"`; 10m for Codex), else `unknown`.
- `subagents` groups Claude Code turns by `x-claude-code-prompt-id` and `x-claude-code-agent-type`. Routed API requests are not covered by either view.

### Savings figures and the pace meter

- `GET /api/stats` returns the `/health` payload, including `savings` and `pace`.
- `savings.netSaved` is tokens StingyRoute stripped plus input tokens it moved to a free or cheaper tier. `savings.cachePreserved` is provider cache reads, which are not StingyRoute compression.
- Dollar values are estimates at API list price (`src/pricing.js`, or prices in `providers.json`). Unknown models use `shadowBillInputPer1M` / `shadowBillOutputPer1M` and are labelled estimates. If those are set to anything but 0.50 / 2.00, they apply to every model. In `/api/stats`, `shadowBillBasis` is `{ basis: "model" | "override", fallbackInputPer1M, fallbackOutputPer1M, label }`, and the top-level `shadowBillInputPer1M` / `shadowBillOutputPer1M` are `null` unless there is an override.
- Prices include 1h cache writes (2x input), the Haiku 5.5 tier above 100k prompt tokens and the OpenAI tier above 272k. Stripped tokens are valued in the same uncached, cache read and cache write proportions as the prompt they came from.
- Net savings subtract `keepWarmPingUsd` and `retrievalUsd` (`read_blob` results at the rate they arrived at). `STINGYROUTE_TOOL_COST=off` also stops the retrieval count.
- Offload savings are counted only from this version on.
- `pace` covers the Claude 5h and 7d windows from the last `anthropic-ratelimit-unified-*` headers. It is empty after a restart until Claude answers a turn.
- `settings.subscriptionPassthrough.autoOffloadAtUtilization` (above 0, at most 1; default `null`, off) offloads the turns named by `offloadHints.classes` and `agentTypes` once 5h utilization reaches it, even with `offloadHints.enabled` false. Turns with deferred tools (Claude Code tool search) are never offloaded. It needs `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1`. The offload target may be a paid provider if your waterfall has one.

### Connect and `--local` files

- `stingyroute connect [ollama|openrouter|gemini|groq] [--local]` enables free providers. Keys are always saved in `~/.stingyroute/.env`, also with `--local`. It exits with 1 when nothing was connected.
- A paid provider that is enabled but has no key is turned off when `connect` saves the key it would use.
- Over SSH, or on Linux without a display, the OpenRouter login shows a code to paste instead of using a local callback.
- With `--local`, the folder's `.env` may only set `PORT`, `HOST`, `DAILY_BUDGET_DEFAULT`, `SHADOW_BILL_*`, `BLOB_SPILLOVER_DIR`, `STINGYROUTE_*` (not `STINGYROUTE_HOME`) and names with `KEY`, `TOKEN` or `SECRET` as a word, such as `GROQ_API_KEY`. Other names and blank values are ignored.

### Wrapper commands and the compaction guard

- `stingyroute [--port N] [--local] claude|codex [args...]` probes `/health`, starts the proxy in the background when nothing answers (log: `~/.stingyroute/proxy.log`), and runs the CLI from PATH. No client config file is written. The proxy keeps running after the CLI exits. A port held by something else is an error.
- `stingyroute claude` sets `ANTHROPIC_BASE_URL` and `CLAUDE_CODE_GATEWAY_HINT_HEADERS` for the child. With `claude-sub` on it removes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_MODEL=auto`; otherwise it removes `ANTHROPIC_API_KEY` and sets the auth token to `PROXY_API_KEY`.
- When no configured provider serves the CLI's own model names, the wrapper makes `auto` the default model for that run and says so: `ANTHROPIC_MODEL` and `ANTHROPIC_DEFAULT_*_MODEL` for Claude Code where unset, `-c model=auto` for Codex.
- `stingyroute codex` selects a `stingyroute` provider with `-c` overrides. With `codex-sub` on it uses `requires_openai_auth`; otherwise `env_key=STINGYROUTE_API_KEY`. An `env_key` or `model = "auto"` left in `~/.codex/config.toml` still applies, so remove them for subscription use.
- With API keys, Codex's namespaced and free-text (`custom`) tools and its `additional_tools` list are sent to the provider as plain functions, and the calls are converted back. Tools that run at OpenAI (`web_search`, `image_generation`, `tool_search`) are left out when the request has other tools.
- The compaction guard fires when the same file read returns the same content `settings.compactionRereadThreshold` times (default 3, 0 disables) within the last `compactionRereadWindow` reads (default 40) after a compaction.
- `settings.compactionGuard`: `observe` (default) only counts, `hint` also answers the turn locally without calling upstream, `off` disables. Counters are `compaction*` in `/health` totals. History is held in memory and resets on restart.
- Shell reads it recognizes: `cat`, `type`, `Get-Content`, `head`, `tail` and `sed -n` on one file, optionally after `cd`.

### Native tool-output trimming (subscription passthrough, `src/optimizer.js`)

- `trimNativeText` is a function of the output text, tool name, settings and compression level only. The same input gives the same bytes on every turn, wherever the message sits.
- File-read tools, unified diffs and unnamed tools are not rewritten. Only the size cap applies to them.
- Other outputs lose ANSI codes and repeated log lines. Above 1,500 characters: runs of 5 or more passing test lines or build/install lines become a count, and `\r` progress frames resolve to the last one. `aggressive` also strips trailing spaces and extra blank lines.
- JSON arrays of 12 or more objects above 3,000 characters keep the first 3, the last 2 and any item mentioning error, warn, fail or exception, with `{"_omitted": N}` in the gaps. Applied only if at least 30% smaller, and never to the output of a shell or code runner, which may be a file.
- The result is never empty and never longer than the input. `singleToolMaxChars` (default 12000) truncates and saves the full text as a blob. `passthroughCompression: "off"` disables all of it.

### Turn-0 prefix tax and session leaderboard

- `GET /api/stats` adds `fleet`, `prefixTax` and `ttlIdleBusts`. Read-only, in memory, last 50 session/agent rows, reset on restart. Requests are never changed by it.
- Rows are keyed by `x-claude-code-session-id` and `x-claude-code-agent-id`; other clients by `prompt_cache_key`, else a hash of the first user message.
- `prefixTax` comes from the newest main agent that sent tools. Token counts are estimates. Costs are cache reads at API list price, not subscription charges.
- The concurrent figure multiplies that one prefix by the rows seen in the last 5 minutes. Subagents with smaller prefixes make it an overestimate.
- Prompt sections are found by markers such as `Contents of .../CLAUDE.md` and "The following skills are available". Unmatched text is counted as base prompt or other context.

### Claude Code auto mode (`src/auto-mode.js`, `src/guarded-api.js`)

- Protocol: [https://code.claude.com/docs/en/llm-gateway-protocol](https://code.claude.com/docs/en/llm-gateway-protocol). The `anthropic-beta` header and the `safeguards` body field travel as a pair; `safeguard_results` comes back in the final `message_delta` or at the top level.
- A request with `safeguards`, or with `"fallback_check":1` in `metadata.user_id`, is never offloaded or translated. On the subscription both go out as received: not trimmed, filtered, deduplicated or given the ledger. After a `safeguards` request, later turns of that conversation are not trimmed either, so the cached prefix stays the same. Auto-mode sessions therefore get no trimming savings. A fallback classifier request is also never answered by a loop guard.
- On API-key `/v1/messages` it goes byte for byte to `api.anthropic.com` with the key of an enabled `anthropic` provider, under the daily cap. It needs a `claude-` model name. Without such a provider or model it gets a 400 naming the field, as do `/v1/chat/completions`, `/v1/responses` and the Codex passthrough.
- `/v1/messages` accepts 2 MB over the normal body limit for requests carrying `safeguards`.
- `/api/stats` totals: `safeguardRequests`, `safeguardResponses`, `fallbackCheckRequests`.

### Agent budgets (`settings.agentBudgets`, `src/agent-budget-config.js`, `src/agent-budgets.js`)

| Setting | Default | Effect |
| --- | --- | --- |
| `agents.<name>.dailyUsd` | none | Paid API spend a day for the agent named by `/a/<name>` or `X-Stingy-Agent`. |
| `agents.<name>.paused` | `false` | Every model request it sends gets a 429, on free models and subscriptions too. |
| `agents.<name>.extra` | none | `{ "day": "2026-12-28", "usd": 1 }` adds to the limit on that UTC day only. |
| `totalDailyUsd` | `null` | Paid API spend a day for all agents together. |
| `alertAt` | `0.8` | Share of a limit at which it warns. |

- An agent with `dailyUsd` is not held to the profile's `dailyBudgetUsd`, unless that is 0, and is left out of the profile's shared spend.
- `POST /api/config` merges `agents` by name. `null` removes one.
- `/health` and `/api/stats` add `agentBudgets`: agents, shared spend per profile, and the total.
- Alerts go to `STINGYROUTE_ALERT_WEBHOOK`: https, or http on this computer. Redirects are refused. Each limit warns once and stops once a day, tracked in `state.json`.

### Subagent limits (`settings.subagentLimits`, `src/subagent-limits.js`)

| Setting | Default | Effect |
| --- | --- | --- |
| `maxUsd` | `null` | Paid API spend allowed to each subagent. `null` is off. |
| `maxToolCalls` | `null` | Tool calls allowed to each Claude Code subagent. `null` is off. |
| `maxPerSession` | `null` | Subagents one Claude Code session may start in 24 hours, all types together. |
| `types.<name>` | none | `maxUsd` and `maxToolCalls` for one subagent type, in any capitals. A field left out uses the general one. |

- `maxUsd` applies in the proxy to every lane of a session except `main` (see Agent guard for lanes), and stops with kind `subagent_budget`. The type is `x-claude-code-agent-type`, `x-openai-subagent` or `x-stingyroute-role`.
- `maxToolCalls` applies in the Claude Code hooks, by `agent_id`. In-process teammates have one too and are counted. `SubagentStop` resets the count, and so do 30 minutes without a call.
- `SubagentHandback`, `StructuredOutput`, `SendMessage` and `ReportFindings` are never counted or refused.
- From 10 calls up, a note is added when a fifth is left. The fourth refused call also returns `continue: false`, which ends that subagent only.
- `maxPerSession` counts allowed `Agent` calls by `session_id`, nested ones too. Workflow agents make no such call and are not counted.
- After a subagent is ended, the main agent gets one note at its next tool event. A nested caller gets it with the `Agent` result.
- When `providers.json` does not load, hooks use `hook-settings.json`, a copy of the last settings that did, and show a `systemMessage` at most every 30 minutes. A damaged tracking file is renamed to `.damaged` and started again.
- Counts are in `hook-subagents.json` (200 entries, one day). `/api/stats` reports `subagentLimits.limits` and `subagentLimits.stops`.
- `POST /api/config` merges `types` by name. `null` removes one.

### Plan usage (`src/plan-report.js`, `src/long-chat.js`)

- `stingyroute usage` and the MCP tool `plan_usage` read `projects/**/*.jsonl` under `CLAUDE_CONFIG_DIR` or `~/.claude`. Each reply counts once by message id, also when a resumed session repeats it.
- Shares are list-price estimates from `src/pricing.js`, one hour cache writes included. "Beyond 150,000 tokens" is the cache read cost of the part of each prompt past that size. It leaves out what compacting would have cost.
- A conversation counts as stored again when over half of a prompt at least 60% as long as the one before was written to the cache. It counts as a break when the gap was longer than the cache lifetime.
- Limits: `hooks/module.js` is a Claude Code hooks module (2.1.287 or newer; older versions skip it and keep the other hooks). On `session.measure` with `rateLimits` changed it runs `src/limit-entry.js`, which appends `{ at, kind, percent, reset }` to `<home>/limits.jsonl`. `stingyroute start` does the same from the `anthropic-ratelimit-unified-*` headers. Readings count for 90 days.
- `limits` in `usage --json`: for `seven_day` and `five_hour`, `usdPerPoint` is list-price use on this computer per percentage point, in the last `days` and in as many before. It is `null` under 10 points. A change under 20% is reported as "about the same". A rise of 3 points or more over at least 15 minutes without a reply here counts as `awayPoints` and stays out of `usdPerPoint`.
- `backgroundShare` is the share of sessions whose `entrypoint` starts with `sdk-` (`claude -p` and the Agent SDK).
- `settings.longChatWarning` (default `150000`, `0` is off): the `Stop` hook reads the last 512 KB of the session file and shows a `systemMessage` at that size and at each doubling. `SessionStart` uses `prompt_cache_likely_expired` and `context_tokens` from 50,000 tokens up. Claude itself does not see either message.

### Explain first (`settings.explainFirst`, `src/explain-first.js`)

- Default `false`. Works in Claude Code (plugin) and Codex (hooks and MCP server). While on, the plugin's MCP server (`src/mcp-entry.js`) also lists `explain_change`. `stingyroute mcp` lists it only for Codex, because nothing would ask the user in other apps.
- `PreToolUse` refuses the first `Edit`, `Write` or `NotebookEdit` of a request (`prompt_id`) until `explain_change` was called, and answers `ask` for that call with the popup text. `PostToolUse` of it means that the user agreed. After two refusals without an explanation, the edit itself is sent to the user.
- In Claude Code 2.1.287 or newer, `hooks/module.js` asks with `$.ui.ask` before the permission prompt and notes a yes through `src/explain-entry.js`. Older versions show the text in the permission prompt.
- Shell commands that write to the project (`shellWrites`: redirects, `sed -i`, `Set-Content`, `writeFile` and the like) need an explanation too.
- `SessionStart` (also after `/clear` and compaction) adds `SESSION_NOTE`, which tells Claude to use `explain_change` for the approval steps of other skills.
- A file outside the explanation gets `ask`. Files agreed on stay open for 30 minutes across requests. The temporary folder and `~/.claude` are exempt unless the project is inside them.
- Shell commands that match the list in `RISKY` get `ask`. When Claude Code reports `bashEditDiff`, changed files outside the explanation are shown to the user afterwards.
- Codex: `PreToolUse` blocks `apply_patch` and shell commands that write, and gives a `ref` made from the session id (`SessionStart` gives it too). `stingyroute mcp` then lists `explain_change` for Codex and asks through MCP elicitation, in the way of revision 2026-07-28 or the older one. Each question counts once and only for the arguments the user saw. Commands that are hard to undo need an explanation with `undo: "hard"` in the same turn. Background runs (`codex exec`) cannot ask, so their changes are refused.
- Changes that were held back count separately in the loop breaker.
- Skipped when `CLAUDE_CODE_SESSION_ATTENDED` is `0`, for `sdk-` entry points, and in the `plan` and `dontAsk` modes. State: `<home>/hook-explain.json`, 24 hours.

### Safety copies (`src/undo.js`)

- Made while `settings.explainFirst` is on (Claude Code and Codex), and through the proxy while `settings.askInChat` is on. One copy for each request, before its first change, in `<home>/undo`. The last 30 are kept for up to 14 days.
- Left out: folders that a tool can make again, files over 20 MB, and projects over 300 MB, over 20,000 files or that take over 10 seconds. The home folder is refused.
- `stingyroute undo` puts back changed and deleted files and removes new ones. It saves the state before that first, so an undo can be undone.

### Ask in chat (`settings.askInChat`, `src/ask-in-chat.js`, `src/agent-copy.js`)

- Default `false`. For agents without hooks, on `/v1/chat/completions`, `/v1/messages` and the translated `/v1/responses`. Skipped for native Gemini, native Responses, subscription passthrough and computer use, and for sessions where the plugin already asks.
- A reply with a tool call that matches `RISKY`, a risky connector call or `exposedSecret` is held back. The client gets a normal text reply with the exact call, which ends in `[ask <signs>]`. Each sign is an HMAC of the session and the call, with a key that lives as long as the process, so a model cannot write one itself.
- A call with a `code` argument that uses `tools` is a program ("code mode", as in OpenCode 2). `src/script-calls.js` reads its calls without running it, and each one is checked as above. Names, joined text, templates, loops over lists and input blocks are followed. Text worked out while it runs is not: then every text outside the calls is checked too. A yes covers the whole program.
- A plain yes as the next user message lets exactly that call through. Any later user message cancels it.
- Toward the model, the question is replaced by its own tool call and a result that says it was held back (`withHeldCalls`, `withHeldBlocks`). Without this, Claude Haiku 5.5 told the user that it had made the question up. Native Anthropic requests with thinking on keep the question as text, because the signed thinking is not stored.
- Before a reply with a call that may change files goes out, `src/copy-entry.js` copies the project in its own process, for at most 20 seconds. It needs a direct request from this computer and a local folder named in the system prompt. Network paths are never opened. A failed copy never stops the agent, and `stingyroute now` gives the reason.

### What agents are doing (`src/now.js`, `src/agent-watch.js`, `src/checked.js`)

- `stingyroute now` and `GET /api/now`. Hooks write `<home>/hook-now.json`. For agents without hooks, `watchAgent` reads files, commands and exit codes from the requests that pass through the proxy. That is kept in memory for the last 50 sessions, without prompts or replies.
- Something counts as tested only when a command that tests, builds or runs the code ended after the last change. A test command that ran no tests does not count.

### Update check (`settings.updateCheck`, `src/update-check.js`)

- Default `true`. The plugin's MCP server and `stingyroute start` in a terminal read `https://registry.npmjs.org/stingyroute/latest` at most once a day and keep the version in `update-check.json`.
- The `SessionStart` hook shows it at most once a day. `STINGYROUTE_NO_UPDATE_CHECK`, `NO_UPDATE_NOTIFIER` and `CI` turn it off.

### Agent guard (`settings.agentGuard`, `src/agent-guard.js`)

| Setting | Default | Effect |
| --- | --- | --- |
| `agentBudgetUsd` | `null` | Paid API spend allowed to one agent lane. `null` is off. |
| `sessionBudgetUsd` | `null` | Paid API spend allowed to one session, all its agents together. |
| `maxRequestsPerMinute` | `120` | More than this from one lane trips it. `0` is off. |
| `maxConsecutiveErrors` | `25` | Failed tool results in a row (Anthropic format), or requests in a row rejected with 400, 413 or 422. `0` is off. |
| `maxLoopBlocks` | `3` | Loop or compaction guard answers within 10 minutes before a hard stop. `0` is off. |
| `cooldownMinutes` | `10` | How long a tripped lane stays stopped. |

- A lane is `x-claude-code-session-id` plus `x-claude-code-agent-id`. For Codex it is the session and thread ids, or `prompt_cache_key`; a thread with `x-codex-parent-thread-id` counts toward its parent's session. Requests naming no session only meet the daily cap.
- A stop is HTTP 429 with `x-should-retry: false`. Spent daily budgets and free-only refusals carry that header too. A budget merely held by a request in flight does not.
- Spend caps cover API-key spend. Subscription turns cost nothing, so only the breakers apply to them, and a lane past its cap is no longer offloaded.
- Fallback classifier requests skip the breakers but not the spend caps.
- Held in memory (500 lanes, 200 sessions, 50 stops), so a restart clears it. `/api/stats` reports `agentGuard.stops`.
- A final upstream 429 or 529 on the routed API keeps the provider's status, body, `retry-after` and `x-should-retry`.

### Computer use and browser loops (`settings.computerUse`, `src/computer-use.js`)

| Setting | Default | Effect |
| --- | --- | --- |
| `dedupScreenshots` | `false` | A screenshot identical (SHA-256) to the one before it becomes `[unchanged screenshot, same as turn N, blob:<id>]`. |
| `keepScreenshots` | `null` | Keep the last K distinct screenshots. Older ones become `[old screenshot pruned, turn N, blob:<id>]`, decided only when the cache is cold or the history was just compacted. |
| `coldAfterMs` | `null` | Idle time that counts as cold. `null`: 5m for Claude on the Messages API (1h with a 1h TTL), 1h otherwise, 24h with `prompt_cache_retention: "24h"`, longer with keep-warm on, plus 1m. |
| `filterDom` | `false` | Drops unnamed wrappers and repeated lines from accessibility trees, and scripts, styles, SVG and comments from HTML. The raw text goes to a blob, named by the spill marker. |
| `frameLoopThreshold` | `0` | This many identical screenshots in a row, or clicks and scrolls ping-ponging between two screens (4 or more), get HTTP 429 with `x-should-retry: false`. |

- Applies to all API-key routes and both subscription passthroughs, only to results of tools whose name says computer, browser, screenshot, playwright, puppeteer, chrome or devtools, of Anthropic's `computer` and `browser` toolsets, and images from `exec_js`/`exec_py`. Other images still go to the vision sidecar.
- Only inline base64 screenshots are compared. A Responses `computer_call_output` is never rewritten, though it counts for the loop breaker. Screenshots sent in user messages are not covered.
- Requests with `safeguards` or `fallback_check` are never touched or stopped. A conversation that has sent `safeguards` is not rewritten afterwards. Auto mode sends `safeguards`, so these settings do nothing there.
- `dedupScreenshots` and `filterDom` are fixed per conversation (in memory, 500 lanes). After a restart the same rewrites are rebuilt from the history, but pruned screenshots are sent in full again, which misses the cache once.
- The loop stop is read from the history, so a new user message clears it. An unchanged screen after an intentional `wait` action does not count.
- Nothing new is pruned on Anthropic requests with extended thinking on or thinking blocks in the history, since that would make the API reject them.
- A screenshot blob holds the image as a data URL. Recovering text needs `stingyroute mcp` (`read_blob`). Screenshots share the blob store limits (200 files, 50 MB) with other spills.

### OpenAI Responses computer use (`src/native-responses.js`)

- A `/v1/responses` request with `previous_response_id`, `item_reference`, a `computer` or `computer_use_preview` tool, or `computer_call` items goes to the provider's own `/v1/responses`, untranslated. That needs an `openai` provider on `api.openai.com`, or `nativeResponses: true` on it. Otherwise it gets a 400.
- A stored chain (`previous_response_id`, `conversation`, `item_reference`) is sent as the client's own bytes; only the model name is changed when the proxy picked it. Nothing is deduplicated, pruned or filtered. Budgets, rate limits and usage metering apply.
- A translated reply's id means nothing to OpenAI. A loop whose first turn has no computer tool, such as code execution with `exec_js`, needs `nativeResponses: "always"` on the provider, which forwards every Responses request it is first in line for. `nativeResponses: false` turns native forwarding off.
- Natively forwarded requests get no failover and no `extraBody`, `stripFields` or `maxOutputTokens`. A chain stays on the provider and key that answered it (in memory, 2000 responses).
- The loop breaker remembers each chain's recent screens by response id, or by `conversation` id. After a restart it starts counting again.
- `maxRequestCostUsd` on a stored chain counts the tokens the chain's last reply reported plus the new items, because OpenAI bills the whole history each turn. After a restart, or on a chain StingyRoute did not start, it sees only the new items until the next reply.
- StingyRoute answers Freefall and browser-use stops with 402 when their User-Agent, or `x-stingyroute-client`, names them. An unnamed browser-use gets the 429 with `x-should-retry: false`. browser-use 1.0 is unnamed by default: it sends a `pydantic-ai/` User-Agent. `stingyroute setup browser-use` shows how to add the header.

### Thinking, tool call and prose split (`src/output-waste.js`)

- `output` in `/health` and `/api/stats` carries `thinkingTokens`, `toolCallTokens`, `proseTokens` and `overThinking` on `totals` (kept in `state.json`) and on the rows of `sessions` (session and agent lane), `bySession` and `models` (in memory, 50 each). `overThinkingTurns` lists the last 20 flagged turns.
- Thinking is the provider's `output_tokens_details.thinking_tokens` or `reasoning_tokens` when sent. Tool calls and prose share the rest by character size, so they are estimates.
- Without a count, a reply with thinking blocks or reasoning items counts the output not explained by visible text (about 4 characters per token) as thinking.
- Over-thinking: at least 2,000 thinking tokens and 4 times the rest of the output.
- Observation reads a copy of the response after it has been written to the client. Only sizes are kept.

### Claude by name (`src/native-claude.js`)

- Applies to `/v1/messages` with an API key when the agent names a Claude model and it is served by a provider with the `anthropic` dialect, or by a paid OpenRouter provider. OpenRouter gets such requests on `/api/v1/messages`.
- The proxy sets only `model`, a lower `max_tokens` from `maxOutputTokens` or `laneCaps`, the provider's `extraBody`, and cache markers for agents that send none. `anthropic-beta` is forwarded without `oauth-` values.
- The reply is returned as received. With `stream`, everything up to the first tool call is passed on at once. The rest waits for the loop check. After the first event has gone out, a broken stream ends with an `error` event and no other provider is tried.
- The request is rebuilt instead for profiles (`auto`), and with `stripFields`, `lineDedup`, `sessionLedgerInject`, an output style, `passthroughCompression: "aggressive"`, `visionOffload` or `cacheSafeMode: "off"`. Thinking, `output_config` and cache markers survive that. PDFs and server tools do not.

### Cache boosters (`settings.cacheBoosters`, `src/cache-boosters.js`)

| Flag | Default | Effect |
| --- | --- | --- |
| `stabilizeToolOrder` | `true` | Routed requests: sorts `tools` by name. A `cache_control` marker keeps its position. |
| `anthropicAutoCache` | `true` | API-key `/v1/messages`, not Claude Code, no `cache_control` anywhere, at least 1,024 estimated tokens: adds top-level `cache_control: {type:"ephemeral"}`. Not on one-shot screenshot requests, see the next row. Sent to Anthropic-dialect providers and OpenRouter Claude models only. |
| `oneShotScreenshotCache` | `false` | Opt-in for requests with a system prompt, one user message holding an image, and no tools, such as Freefall's planner. On: the marker goes on the system prompt only. Off: neither `anthropicAutoCache` nor `anthropicSystemSplit` marks them, because a cache write costs 1.25 times plain input and a one-off call never reads it back. A chat that opens with a picture looks the same, so its first turn is not cached either. |
| `openrouterSessionPin` | `true` | OpenRouter requests: adds `session_id` derived from the session and agent ids, or from the conversation when the client names no session. A client's `session_id` or `x-session-id` is sent instead, whatever this flag says. `provider.order` is never added. |
| `promoteGpt62Instructions` | `true` | `gpt-6.2*`/`gpt-6.3*`: `instructions` goes first. Routed `/v1/responses` already sends it as the first system message. |
| `promoteGpt62InstructionsPassthrough` | `false` | Opt-in for Codex passthrough (needs the flag above too): moves `instructions` into the first `developer` item of `input`. |
| `injectPromptCacheKey` | `true` | API-key `/v1/responses` sent to `api.openai.com` providers: forwards the client's `prompt_cache_key`, or adds one derived from the conversation when it sent none. The flag controls only the added key. |
| `injectPromptCacheKeyPassthrough` | `false` | Opt-in for Codex passthrough: adds the derived `prompt_cache_key` when the client sent none. |

| `anthropicSystemSplit` | `true` | Routed requests to `anthropic` dialect providers: one breakpoint at the end of the static system prefix. See below. |
| `anthropicSystemSplitPassthrough` | `false` | Opt-in for Claude subscription passthrough. Whole blocks only, never a split string. |

- Subscription passthrough stays byte-faithful unless `promoteGpt62InstructionsPassthrough`, `injectPromptCacheKeyPassthrough`, `anthropicSystemSplitPassthrough` or `lineDedup` is on. Check that the Codex backend accepts a request without `instructions` before relying on it.
- Subscription passthrough bytes can also change through `cacheKeepWarm.subscription` with `adaptiveTtl` (1h TTL), described below.
- Each choice is fixed per conversation (in memory, 1h idle), so editing settings does not rewrite a cached prefix. A restart forgets it.
- `/api/stats` reports `cacheBoosters`: requests each booster changed.
- A `prompt_cache_key` with more than 15 `/v1/responses` requests in a minute (OpenAI providers and Codex passthrough) is listed in `cacheKeyWarnings` on `/api/stats` (newest first, 20 keys, kept in `state.json`). It is advisory: nothing is delayed or changed.

### System prompt split caching (`src/system-split.js`)

- The static prefix is the system text before the first line that names the environment, git status, the date or time, the working directory or a session id, or that holds a timestamp. An `x-anthropic-billing-header` block stays first and is not tested.
- The breakpoint goes at the end of that prefix. A string or block holding both parts is split in two with the text unchanged.
- Markers in `tools`, `system`, `messages` (tool results included) and top-level all count. At four, nothing is added. It is a 1h marker when a later one is 1h.
- The position is held per conversation lane while the text before it is unchanged. Prefixes under about 1,024 tokens are left alone, as are providers with `explicitCacheControl: false`.
- Never applied to requests with `safeguards` or `fallback_check`.

### Cross-output line dedup (`settings.lineDedup`, `src/line-dedup.js`)

Off by default, because it changes what the model reads.

- A run of at least 3 lines and 120 characters that repeats an earlier tool result becomes `[N lines identical to lines A-B of the earlier tool result ID, from "..." to "..."]`.
- Only the later result changes. Its bytes depend only on the results before it, so every later turn resends them.
- File reads, diffs and tools with no name are never rewritten, though later output may point at them.
- The setting is fixed per conversation when first seen. Requests with `safeguards`, `fallback_check` or `context_management` are not deduplicated, and a lane that sent the first two stays that way.
- Covers both subscription passthroughs and the three routed API routes.

### Session-pinned key pools (`apiKeyEnvs`, `src/credential-pool.js`)

Add more keys for one provider next to `apiKeyEnv`, at most 16:

```json
{ "id": "claude", "apiKeyEnv": "ANTHROPIC_API_KEY", "apiKeyEnvs": ["ANTHROPIC_API_KEY_2"] }
```

- A session is pinned to one key at its first request. Subagents share their session's key.
- A key answering 401, 403, 429 or 5xx cools down for 60 seconds.
- A session is warm for 5 minutes after a success on Anthropic (1h with a 1h marker, longer with keep-warm) and 30 minutes elsewhere. A warm session keeps its key and gets the upstream error, with no failover to another key or provider.
- A new or cold session moves to a healthy key, retrying within the same request. When every key is cooling, it goes to the next provider.
- Guarded auto mode requests use the session's key on the same Anthropic provider.
- RPM, TPM and daily limits are still counted per provider, not per key. Balance lookups use one key.
- Pins are in memory (2,000 sessions). A restart picks the same key for a session by hash, but forgets cooldowns.

### Offline replay benchmark (`npm run bench`)

`bench/fixtures.js` holds synthetic agent sessions. `bench/run.js` replays them through the proxy against fake upstreams, checks that a second replay sends the same bytes, that earlier messages are resent unchanged and that safeguards traffic is verbatim, then prices the input under a simulated prompt cache. The figures are estimates, not billed amounts. `scripts/bench.js` is a separate live benchmark.

It also prints the same corpus three ways (client direct, feature off, feature on) with uncached input, cache read and cache write tokens, net savings after `read_blob` retrieval tokens and keep-warm ping cost, and a cache-integrity table that counts prefix changes the client did not make (target 0). The run is labelled "fixture replay, not a live bill" and makes no paid calls.

- `npm run bench -- --trace <file>` prices recorded usage, given as a JSON array, `{ "records": [...] }` or JSON lines of `{ "arm": "off", "model": "claude-sonnet-5-6", "usage": { ... }, "billedUsd": 0.01, "kind": "keep_warm_ping" }`. `usage` is the provider's own object (Anthropic or OpenAI). `arm` is `direct`, `off` or `on`; `billedUsd` and `kind` are optional. Output and thinking tokens come only from here.
- Fixtures under `test/fixtures/phase3/` are included: JSON, or modules exporting `fixtures`. Each is `{ name, mode, turns: [{ at, lane, headers, body }] }` with `mode` one of `claude-sub`, `codex-sub`, `api-anthropic`, `api-openai`, and optional `verbatim`, `on`, `off` (settings) and `onEnv`, `offEnv` (environment).
- `bench/phase3.js` turns the raw samples there (`m/` idle patterns, `n/` diagnostics, `o/` tool outputs) into sessions and prints them in their own table, one feature at a time. A file that cannot be read fails the run.

### Doctor port check (`src/doctor.js`)

`stingyroute doctor` reports whether the configured port is free, held by a StingyRoute (by the shape of `/health`), or held by another program such as Headroom, whose proxy also defaults to 8787. It only reads, and never stops a process. `stingyroute start` prints the same message when the port is taken. Use `--port` or `PORT` to move. When the listener is a StingyRoute, its MCP schema advice is printed too.

### Cache-aware offload (`settings.cacheAwareRouting`, `src/affinity.js`)

| Setting | Default | Effect |
| --- | --- | --- |
| `classificationMode` | `"user_turn"` | The model is picked when a new user prompt arrives and held for its tool rounds. `"per_request"` picks again on every request. |
| `breakEven` | `true` | A new turn stays on the warm model when `warm cache-read price * last cache-read tokens` is less than `cheap input price * estimated prompt tokens`. |
| `stallEscalation` | `true` | After 2 identical tool calls or 2 tool errors in a row, the next attempt moves one tier up. |

- Applies to profile routes (`auto` and named profiles) and to offloaded Claude subscription turns. A model the client named itself is never reordered.
- Only the provider order changes. Request bytes are not rewritten.
- Budget, quota, cooldown, free-only and paid-only rules run first. A held or escalated provider that is not eligible is skipped, and escalation can spend paid budget if the waterfall has a paid provider.
- Tiers are the eligible providers sorted by list input price, with waterfall order breaking ties.
- On the subscription the tier above the last offload provider is your plan model. A turn that started on the plan stays there even if the automatic offload threshold is crossed mid-turn.
- A cache read counts as warm for 5 minutes. Only cache reads count, so the first turn after a cache write is not protected.
- Tool errors are only visible on Anthropic-format requests (`is_error`). OpenAI and Responses clients are escalated on repeated calls only.
- A reply blocked by the loop guard also moves the next attempt up. State is held in memory, one entry per conversation and subagent, and resets on restart.

### Side-lane offload for API-key traffic (`settings.auxOffload`, `src/aux-offload.js`)

| Setting | Default | Effect |
| --- | --- | --- |
| `enabled` | `false` | Moves eligible side lanes on `/v1/chat/completions`, `/v1/messages` and `/v1/responses` to `target`. |
| `target` | `"free"` | Profile whose waterfall serves offloaded lanes. It may list cheap paid providers. |
| `explorer` | `true` | Read-only explorer subagents and reviewers. |
| `auxiliary` | `true` | Titles, classifiers, summaries, memory consolidation. |
| `compaction` | `false` | Compaction summaries. The summary replaces the main context, so it is a separate opt-in. |

Traffic is classified by the first source present:

| Order | Source | Offloadable | Never offloaded |
| --- | --- | --- | --- |
| 1 | `x-claude-code-request-class`, `x-claude-code-agent-type` | agent type `Explore`; class `auxiliary`, `compaction` | `main`, `fork`, every other agent type |
| 2 | `x-claude-code-agent-id`, `x-claude-code-parent-agent-id` | nothing: a separate lane, but not known to be read-only or not a fork | all |
| 3 | `x-openai-subagent` | `review` (explorer), `memory_consolidation` (auxiliary), `compact` (compaction) | `collab_spawn`, custom labels |
| 4 | `x-stingyroute-role`, `x-stingyroute-agent` | role `explorer` or `reviewer` (explorer), `summarizer` (auxiliary) | `heartbeat`, other roles, or no role |

- Claude Code sends the hint headers behind a custom base URL only with `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1`. `stingyroute claude` sets it for the child process only. Set it yourself if you start `claude` another way.
- Never offloaded: requests with a `safeguards` field, `"fallback_check":1` in `metadata.user_id`, or agent type `fork`. An explorer lane that sends one stays on its own route from then on. This is the only time an offloaded lane changes model while its provider is configured.
- The first request of a lane decides. It tries the target waterfall in order, and the provider and model that answer are pinned for the life of the lane. If none answers, or an explorer lane already has assistant replies, the lane stays on its own route.
- A pinned lane never fails over. Quota, budget and upstream errors go back to the client. Removing or disabling the pinned provider, or switching the feature off, returns the lane to its own route.
- The original route's limits still apply: free-only, paid-only, `excludeTrainingFree`, `maxRequestCostUsd` and the daily budget. A spent cap leaves only free providers. A paid-only request is offloaded only to a paid-only target.
- Pins are kept in `offload-lanes.json` in the StingyRoute home (hashed lane ids, 2,000 most recently used).
- Subscription passthrough is not covered and stays unchanged. It has its own `offloadHints`.
- `x-stingyroute-*` headers are never sent upstream. `x-codex-turn-state` passes both ways on Codex subscription passthrough. Routed requests are translated to another API, so it is not relayed there.

### Side-lane effort and output caps (`settings.laneCaps`, `src/lane-caps.js`)

| Setting | Default | Effect |
| --- | --- | --- |
| `enabled` | `false` | Caps side lanes on the three API-key routes. Independent of `auxOffload`. |
| `effort` | `"low"` | `"low"`, `"medium"`, or `null` to leave effort alone. |
| `maxTokens` | `null` | Upper limit on output tokens. A low value cuts replies and tool calls short. |
| `auxiliary` | `true` | Titles, classifiers, summaries (including role `summarizer`), memory consolidation. |
| `explorer` | `true` | Read-only explorer subagents and reviewers. |
| `heartbeat` | `true` | Requests with `x-stingyroute-role: heartbeat`. No client marks heartbeats by itself. |

- Lanes are classified as in the table above. Main, worker, fork and compaction traffic is never capped, nor are subscription passthrough, requests with `safeguards`, or `fallback_check` requests.
- A lane is capped from its first request or never. A first request that already holds assistant replies is left alone, so a heartbeat inside a main conversation is not capped. The decision and its values are saved with the lane pins, so a settings edit or restart does not change a running lane. Switching the feature off does.
- An explorer or heartbeat lane that sends `safeguards` or `fallback_check` stays uncapped from then on.
- The client's stricter value wins: a lower effort or a smaller `max_tokens` is kept. A higher one is lowered.
- Effort is sent as `output_config.effort` to Anthropic providers and `reasoning_effort` to OpenAI-format providers, and only to models known to take it (Claude Opus 4.5+, Sonnet 4.6+, Haiku 5.5, Fable, Mythos, and `o3`, `o4`, `gpt-5`+ on `api.openai.com`). Set `supportsReasoningEffort` on a provider to override. Gemini-format providers get the output limit only.
- The value is set even when the client sent none, so a model whose own default is lower would be raised to it.
- `max_tokens` is not lowered to or below an Anthropic thinking budget.

### Anthropic cache keep-warm (`settings.cacheKeepWarm`, `src/cache-keep-warm.js`)

| Setting | Default | Effect |
| --- | --- | --- |
| `enabled` | `false` | API-key `/v1/messages` turns served by an `anthropic` dialect provider. |
| `subscription` | `false` | Claude subscription passthrough. Off by default because pings spend your plan's rate limits while you send nothing, and the OAuth header stays in memory between turns. |
| `intervalMs` | `270000` | Idle time before a ping (at most 290000). |
| `maxPings` | `11` | Pings per idle period, about 50 minutes. |
| `adaptiveTtl` | `true` | After a cache expires during a pause of 5 to 60 minutes, use `ttl: "1h"` for the rest of that session. 1h writes cost more. Only covers traffic switched on above. |

- A ping replays the last cache-marked request with `max_tokens: 1` and no streaming. It is billed: API-key pings count toward the daily budget and stop when the next one would pass it. A ping waits while a paid request is in flight, and a cancelled ping is charged at its estimated cost.
- A thread stops pinging on the first HTTP or network error, a ping that reads nothing from cache, or `maxPings`. A new turn cancels the pending ping.
- Not pinged: requests with only `1h` markers, `thinking.type: "enabled"` (a thinking budget cannot fit in 1 token), auxiliary and compaction calls.
- While a ping is pending, that request and its auth header are held in memory (16 threads, 64 MB at most). They are never logged or written to disk.
- `/api/stats` reports `keepWarm`, and fleet rows carry `keepWarmPings`, `keepWarmStoppedReason` and `adaptiveTtlPromotions`.

### Cache lifetime advice (`src/ttl-advisor.js`)

- Each cached Claude lane gets a 5m or 1h recommendation from its last idle gaps: 1h only when gaps of 5 to 60 minutes keep coming back. A 5m write costs 1.25x input and a 1h write 2x.
- Advice only by default. `STINGYROUTE_TTL_APPLY=1` adds `ttl: "1h"` to the tools and system markers, only on a cold start, and then keeps it until the next cold start. Reading a 5m entry through a 1h marker does not extend it, so warm lanes are never switched.
- Client 1h markers win, 1h markers stay ahead of 5m ones, and `safeguards` / `fallback_check` requests are never touched. A lane whose upgraded request gets a 400 is not upgraded again.
- A cold resume is a turn after the entry expired that rewrote at least part of what it had cached. Its estimated extra cost is in `keepWarm.ttlAdvisor.recentColdResumes`.
- `keepWarm.ttlAdvisor.openai` lists 12h retention advice and warnings for the Responses API. It changes no request.

### Arrival filters (`src/arrival-filters.js`)

`STINGYROUTE_ARRIVAL_FILTERS=1` (default off) shortens build, test, install and large record outputs in proxied requests, for clients without hooks.

- Only results that answer the latest model turn are considered. The replacement is recorded per session, survives a restart, and is resent byte for byte.
- The raw text, with secrets redacted, is saved as `blob:<id>` and the output ends with the `read_blob` hint. Record arrays are only sampled when the client has `read_blob`.
- Left alone: failures and warnings, file reads, printed files, diffs, images, outputs under 1,500 characters, already filtered outputs, and `safeguards` / `fallback_check` requests.
- On subscription passthrough and native Gemini, an output the regular trimmer already shortens as well is left to it.
- Any error forwards the original.

### MCP schema and tool cost diagnostics (`src/mcp-bloat.js`, `src/tool-cost.js`)

- `mcp` in `/api/stats` estimates schema tokens per MCP server and tool, upfront or deferred, and counts requests whose `defer_loading` or `tool_reference` blocks were lost upstream. It also spots a session that dropped deferral after a 400 or 422. Advice only. `STINGYROUTE_MCP_DIAGNOSTICS=off` turns it off.
- `toolCost` divides each request's list-price cost among the tool results that arrived in it, by estimated size. The parts add up to the request cost. `STINGYROUTE_TOOL_COST=off` turns it off.
- Both are in memory, bounded, and reset on restart.

### Cheap digests (`settings.cheapDigests`, `src/digest.js`)

Off by default. Claude Code `PostToolUse` hook only. A large read-only result is replaced by a summary from a model behind the local proxy, so the proxy must be running. The summary ends with `[digest of N lines; blob:<id>; read_blob id=blob:<id> mode=lines start_line=1 end_line=80]`, and `<id>` holds the redacted original. Recovery needs `stingyroute mcp` in the client, with a `read_blob` that accepts `blob:<id>` and `mode=lines`.

| Setting | Default | Effect |
| --- | --- | --- |
| `enabled` | `false` | Master switch. |
| `profile` | `"free"` | Proxy profile that writes the digest. |
| `allowPaid` | `false` | Allow paid providers. Also pick a profile that is not free-only, such as `auto`. |
| `timeoutMs` | `20000` | Wait for the digest (at most 50000). |
| `dailyMaxCalls` | `50` | Digest calls per UTC day, failed ones included. |
| `dailyBudgetUsd` | `0.1` | Paid digest spend per UTC day. The profile's own budget also applies. |
| `minFileLines` | `350` | Whole-file reads longer than this qualify. |
| `minWebTokens` | `4000` | Fetched pages above this estimate qualify. |
| `maxDigestTokens` | `700` | Output limit of the digest call. |
| `maxInputChars` | `200000` | Larger inputs are left alone rather than digested in part. |
| `retrievalRate` | `0.5` | Expected `read_blob` calls per digest. |
| `retrievalOverheadTokens` | `1500` | Input-token cost assumed for the extra turn of a retrieval. |
| `mainInputPer1M` | `2` | Main model input price, to weigh a paid digest call. |
| `codeAgentTypes` | `["Explore", "Plan"]` | Subagents that cannot edit, so their code reads may be digested. |

- A digest is used only when the input tokens it saves beat `retrievalRate * (80 lines + retrievalOverheadTokens)` plus the call cost.
- Code is never digested for the main agent or other subagents, because a hook cannot tell whether an edit is coming. Prose, logs and tables (`.log .out .txt .md .markdown .rst .adoc .csv .tsv .jsonl .ndjson`) are, except agent instruction files.
- Never digested: ranged or partial reads, files edited this session, a second whole read of the same file by the same agent, images, PDFs, notebooks, binaries, diffs, sensitive paths.
- The file text is sent to the digest provider after secret redaction. Free tiers may log or train on it: set `excludeTrainingFree` on the profile if that matters.
- Any error, timeout, cap or cut-off reply leaves the normal hook output.

### ChatGPT Plus/Pro in Codex CLI (subscription passthrough)

- Implemented in `src/passthrough-codex.js`, off by default (`settings.subscriptionPassthrough.codex`, or `stingyroute setup codex-sub`). Gateway guide: [https://learn.chatgpt.com/docs/enterprise/connect-to-a-gateway](https://learn.chatgpt.com/docs/enterprise/connect-to-a-gateway)

- An unmodified Codex CLI signs in by itself (`requires_openai_auth = true`) and sends its own token. StingyRoute forwards that one request to `https://chatgpt.com/backend-api/codex` (`/responses`, `/models`) and to no other host. Direct loopback clients only.

- StingyRoute NEVER reads `~/.codex/auth.json`, never stores or logs the token, and never sends `sk-` keys, provider keys, `PROXY_API_KEY`, or a JWT from another issuer to `chatgpt.com`.

- The body stays in native Responses format. Only tool output text is trimmed, and every other byte is sent as received (see the opt-in cache boosters above).

### OpenAI `Sign in with ChatGPT` for StingyRoute itself (SIWC, v2.0 roadmap, not implemented)

- This is a different flow: StingyRoute would be the OAuth client and hold its own token. It would use the **public** `https://api.openai.com/v1/responses` (dynamic client registration + PKCE loopback), not `chatgpt.com/backend-api/codex`, which is only for the Codex CLI passthrough above.

- Requires `store: false`, `stream: true`, `developer` role (no `system` role), strips `temperature`, `max_output_tokens`, `max_tool_calls`, `metadata`, `user`, `background`, `conversation`, `moderation`, `multi_agent`, `prompt`, `prompt_cache_retention`, `safety_identifier`. (WebSocket `wss://api.openai.com/v1/responses` gives strongest cache hits.) These limits do not apply to the passthrough.

---

## 2. Model Context Protocol (MCP)

- Spec `2026-07-28` (latest): [https://modelcontextprotocol.io/specification/2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28)

- Previous stable: [https://modelcontextprotocol.io/specification/2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25) (next target: **2027-03-30**).

- **Breaking changes in `2026-07-28`:**

  - Stateless: **removed** `initialize`, `notifications/initialized`, `Mcp-Session-Id`, and `ping`.

  - **Mandatory `server/discover`** RPC (returns `supportedVersions`, `capabilities`, `_meta.io.modelcontextprotocol/serverInfo`).

  - Per-request `_meta`: `io.modelcontextprotocol/protocolVersion`, `clientInfo`, `clientCapabilities`.

  - Unsupported version -> JSON-RPC error *`-32022`** `UnsupportedProtocolVersionError`).

  - **Best practice for `StingyMCP`:** implement **dual-era** `server/discover` AND legacy `initialize` / `notifications/initialized` / `ping`).

- Stdio: newline-delimited JSON-RPC 2.0 on stdin/stdout; **ALL logs strictly to stderr**. Remote uses Streamable HTTP (legacy HTTP+SSE deprecated).

---

### `read_blob` tool (`stingyroute mcp`)

- Read-only (`readOnlyHint: true`) over the local blob store. `id` is `blob:<id>` or the bare 16-hex id.
- `mode` is optional. Omitted, it is inferred: `json_path`, else `query` (search), else `start_line`/`end_line` (lines), else chars.

| Mode | Parameters | Returns |
| --- | --- | --- |
| `chars` | `offset` (0), `limit` (4000, max 8000) | Raw text, next `offset`. |
| `lines` | `start_line` (1), `end_line` (last, inclusive) | `N: text` rows, next `start_line`. A line too long for one reply continues with `mode=chars`. |
| `search` | `query`, `start_line`, `end_line`, `max_matches` (50, max 200) | `N: text` rows for lines containing `query` (plain text, case-insensitive), next `start_line`. Long lines are cut around the match. |
| `json_path` | `json_path`, `offset`, `limit` | The value, pretty-printed. Dotted keys and `[n]` only (`results[0].name`, `[2].id`). Keys containing dots, brackets, spaces, quotes, commas, `*`, `?` or parentheses cannot be addressed. |

- Every reply ends with a bracketed note: what is shown, the total line count, whether output was cut, and the next cursor or `next: none`. Content is capped at about 8,000 characters.
- Unknown or expired handles, bad ranges, non-JSON blobs and invalid paths return `isError: true` with the valid range or a hint.

### Spill marker format

A marker that replaces or follows cut output, on its own line, with `<id>` the 16-hex blob id (`spillMarker(id)` in `src/blobs.js`):

```
[truncated; blob:<id>; read_blob id=blob:<id> mode=lines start_line=1 end_line=80]
```

- It is a function of the id only and is written once at spill time, so later turns resend identical bytes.
- New spill sites (Workload G digests) should use it. Older markers (`[truncated; full raw output saved: blob:<id>]` and similar) stay as they are, and `read_blob` reads their handles too.

---

## 3. Harness Hook Contracts

| Harness | Config Paths | Post-Tool Rewrite? | Pre-Tool Deny | Critical Traps |

|---|---|---|---|---|

| **Claude Code** | `~/.claude/settings.json`, `.claude/settings.json` `hooks`) | **YES:** `hookSpecificOutput.updatedToolOutput` *(v2.1.121+, built-in + MCP)* | Exit `0` + `hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason }` | **Preserve exact object shape** `Bash`: `stdout`, `stderr`, `interrupted`, `isImage`) or silently ignored! On **Windows without Git Bash**, tool is `PowerShell` (match `Bash|PowerShell`). Run `.exenode`, NOT `.cmd.bat`. `WebFetch` pre-summarizes before `PostToolUse`. Docs: [https://code.claude.com/docs/en/hooks](https://code.claude.com/docs/en/hooks) |

| **GitHub Copilot** | `~/.copilot/hooks/*.json`, `.github/hooks/*.json`, or `hooks` in `~/.copilot/settings.json` *(NOT* `config.json`*!)* | **YES:** `{ modifiedResult: { resultType: "success", textResultForLlm } }` *(incl.* `run_program`*)* | Exit `0` + `permissionDecision: "deny"` `preToolUse` command is **fail-closed** on non-zero exit/exit 2; timeouts & HTTP are fail-open!) | `additionalContext` capped at 10 KB. Matcher regex is `^(?:PATTERN)$`. Docs: [https://docs.github.com/en/copilot/reference/hooks-configuration](https://docs.github.com/en/copilot/reference/hooks-configuration) |

| **Cursor / Grok Build** | `~/.cursor/hooks.json` | **Local MCP only:** `{ updated_mcp_tool_output: ... }` *(cloud HTTP MCP sends* `{"redacted": true}`*)* | Exit `0` + `{ permission: "deny", agent_message }` or exit `2` | Permission hooks are **fail-closed** on invalid JSON / schema mismatch! Windows desktop runs hooks via PowerShell. Docs: [https://cursor.com/docs/agent/hooks](https://cursor.com/docs/agent/hooks) · [https://docs.grok.com](https://docs.grok.com) |

| **OpenAI Codex** | `~/.codex/hooks.json` `%USERPROFILE%\.codex\hooks.json`), `.codex/hooks.json` | **NO** `additionalProperties: false`, rejects `updatedToolOutput`!) | `{ decision: "block", reason }` (or `permissionDecision: "deny"` + non-empty `permissionDecisionReason`; trust via `/hooks`) | One unknown key marks hook `Failed` and proceeds! Hook output capped ~2,500 tokens. Known Windows enforce gap `openai/codex#27833`). Docs: [https://learn.chatgpt.com/docs/hooks](https://learn.chatgpt.com/docs/hooks) |

| **Antigravity CLI `agy`)** | `.agents/hooks.json` or `~/.gemini/config/hooks.json` *(NOT* `antigravity-cli/settings.json`*!)* | **NO** `PostToolUse` has no output payload rewrite) | **Exit `0` + `{ "decision": "deny", "reason": "..." }`** | Non-zero exit / invalid JSON **fails open**! Env vars are sanitized. Remote MCP needs **Streamable HTTP** (no legacy SSE). ACP `overwrite` ignored. Docs: `antigravity.google` Hooks & Migration pages |

| **Gemini CLI** *(Enterprise/legacy)* | `~/.gemini/settings.json` `BeforeTool` / `AfterTool`) | No clean rewrite | Exit `2` (reason on `stderr`) | Strict stdout silence (any plain text breaks JSON parsing -> default Allow). MCP tools named `mcp_<server>_<tool>`. Docs: [https://geminicli.com/docs/tools/mcp-server/](https://geminicli.com/docs/tools/mcp-server/) |