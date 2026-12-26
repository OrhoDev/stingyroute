# StingyRoute: 2026 agent runtime gateway research

Research date: December 26, 2026. Scope: how major coding and autonomous agent runtimes beyond Claude Code and Codex can use StingyRoute (127.0.0.1:8787, zero-dependency Node.js ESM) as a drop-in local gateway.

Read first: /workspace/stingyroute_agent_gateway_research.md. Claude Code and Codex wire details (auto-mode safeguards passthrough, x-claude-code-* headers, x-openai-subagent, x-codex-turn-state, retry and retry-after rules) are not repeated here. The 12 anti-patterns in the roadmap still apply.

Method: official docs sites plus raw source files and changelogs from the official GitHub repositories, fetched over HTTPS without cloning. Source observations are from each repo's default branch on December 26, 2026 (OpenCode dev branch, all others main). Nothing was live-tested against a running StingyRoute, so every "works" claim below is a protocol-level expectation that still needs a smoke test.

StingyRoute baseline used for the gap analysis (README snapshot on the box, December 24, 2026): inbound routes are OpenAI-compatible POST /v1/chat/completions, Anthropic-compatible POST /v1/messages, and stateless POST /v1/responses. Profile scoping works through /p/<profile>/... or X-Stingy-Profile. The README lists Gemini CLI under "Hooks and/or the local MCP server", not as an HTTP client, and lists Cline, OpenCode and Aider as "Base URL http://127.0.0.1:8787/v1". Native Gemini is supported as an upstream provider dialect only.

---

## 0. Executive summary

1. **Most runtimes already speak a dialect StingyRoute serves.** OpenCode, Cline, OpenClaw, OpenHands, Goose, Aider and Pi can all be pointed at http://127.0.0.1:8787/v1 through a base URL setting, using Anthropic Messages, OpenAI Chat Completions or OpenAI Responses. The work is mostly correct setup snippets, header detection and retry-safe budget errors, not new protocols.
2. **Gemini CLI is the one real protocol gap.** With a Gemini API key it sends native Gemini requests, POST {base}/v1beta/models/{model}:streamGenerateContent?alt=sse, and the model name lives in the URL path, not the body. GOOGLE_GEMINI_BASE_URL enables this and even selects a dedicated "gateway" auth type. Google login (Code Assist) traffic goes to https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse with an OAuth bearer token and a different envelope, and GOOGLE_GEMINI_BASE_URL does not apply to it.
3. **OpenCode V2 is a gift for multi-agent telemetry.** Current OpenCode is V2 (changelog v2.6.7, December 22, 2026). Every model request carries x-opencode-session-id (the actual session), x-session-affinity, X-Session-Id and x-opencode-session (the affinity id, which child sessions inherit from their parent), plus x-opencode-parent-session-id and x-parent-session-id on child sessions. That gives StingyRoute session and subagent lanes for OpenCode without any new client header.
4. **Session identity on the wire is inconsistent across runtimes.** Cline only sends a session id to its own billing providers (X-Task-ID), to OpenAI Codex (session_id) and to OpenCode Go (x-opencode-session); for OpenRouter it injects body session_id. Goose sends agent-session-id on provider requests. Pi sends session affinity headers only for some compat formats (x-session-id for OpenRouter, session-id and x-client-request-id otherwise) and prompt_cache_key on Responses. OpenClaw sends x-opencode-session only to https://opencode.ai and x-session-affinity only on endpoints whose compat enables it. So for Cline, OpenClaw and OpenHands, per-session grouping at the proxy often has to fall back to heuristics or user-configured headers.
5. **Budget and loop-breaker errors must be shaped per runtime.** OpenCode honors x-should-retry on any failed response. Gemini CLI ignores x-should-retry and retries 429, 499 and all 5xx up to 10 times, but treats a 429 whose message contains "limit: 0" or spending-cap wording as terminal, and never retries 400. OpenClaw retries temporary rate limits up to 15 times, then fails over to another auth profile or model. A single 429 with x-should-retry: false is therefore not enough for every client.
6. **Custom base URLs change request shape in OpenClaw.** When the endpoint host is not the provider's own, OpenClaw drops default Anthropic beta headers on anthropic-messages, drops OpenAI-only fields and prompt-cache hints on openai-completions, and strips prompt_cache_key on Responses unless compat.supportsPromptCacheKey is true. A gateway must not assume those fields are present.
7. **Roo Code is dead.** Its README says the extension was shut down on May 15, 2026 and the repo is archived. It points users to the community fork Zoo Code and to Cline. Treat Roo Code as Tier 3.
8. **MCP stdio works almost everywhere.** OpenCode, Gemini CLI, Cline, OpenClaw, OpenHands, Goose and Pi all support local stdio MCP servers, so stingyroute mcp and read_blob work out of the box. Aider has no MCP support in its repo. Most runtimes also have tool hooks, but hook trimming is client-side and optional; the HTTP layer remains the one place that sees every runtime.

---

## 1. OpenCode (anomalyco/opencode; sst/opencode redirects here)

### 1.1 Proxy and base URL wiring

- V2 config uses a providers map. To route a catalog provider through a proxy, set providers.<id>.settings.baseURL and keep its package, models and connection. Example from the docs: "anthropic": { "settings": { "baseURL": "https://llm-proxy.example.com/anthropic" } }. Source: https://opencode.ai/docs/providers/ (Endpoint section).
- Custom providers default to package @opencode/ai/providers/openai-compatible. Other packages include @opencode/ai/providers/openai/chat, @opencode/ai/providers/openai/responses, @opencode/ai/providers/anthropic, @opencode/ai/providers/anthropic-compatible and @opencode/ai/providers/google. Source: same page, Packages section.
- providers.<id>.headers adds string headers to every request, and providers.<id>.body merges JSON fields into every request body. Both can also be set per model or variant. Source: same page, Requests section.
- Config files: ~/.config/opencode/opencode.json(c) globally, opencode.json(c) and .opencode/opencode.json(c) in the project, plus system directories (/etc/opencode on Linux). Source: https://opencode.ai/docs/config/
- V1 config (still documented under the v1 docs) used provider.<id>.options.baseURL, and custom providers used "npm": "@ai-sdk/openai-compatible". Source: https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/v1/content/providers.mdx
- Subscription paths: ChatGPT Plus/Pro sign-in for OpenAI models. Claude plans go through "Claude Agent", which runs a local Claude Code (2.1.248 or later). Its settings.baseURL maps to ANTHROPIC_BASE_URL, settings.authToken to ANTHROPIC_AUTH_TOKEN and headers to ANTHROPIC_CUSTOM_HEADERS. Plugin http.request and http.response hooks do not run there because Claude Code makes the calls. Source: https://opencode.ai/docs/providers/ and https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/content/claude-agent.mdx
- Request encoding: settings.encoding can be zstd or gzip. OpenAI defaults to zstd only when signed in with ChatGPT and no custom baseURL is set; API keys send plain JSON. Source: https://opencode.ai/docs/providers/ (Request encoding).

StingyRoute setup for V2, Anthropic dialect:

    {
      "providers": {
        "anthropic": { "settings": { "baseURL": "http://127.0.0.1:8787/v1" } }
      }
    }

The /v1 suffix matters: the Anthropic protocol default base URL is https://api.anthropic.com/v1 and the request path is /messages (plus ?beta=true for provider anthropic). Source: https://github.com/anomalyco/opencode/blob/dev/packages/ai/src/providers/anthropic.ts and https://github.com/anomalyco/opencode/blob/dev/packages/ai/src/protocols/anthropic-messages.ts

### 1.2 Wire protocol and headers

- Paths by package: Anthropic /messages on a base ending in /v1; OpenAI chat /chat/completions; Gemini /models/{id}:streamGenerateContent?alt=sse on a base ending in /v1beta. Source: packages/ai/src/protocols/anthropic-messages.ts, openai-chat.ts and gemini.ts in the repo above.
- Responses WebSocket: OpenAI, xAI and supported Azure Responses models can keep one WebSocket per session and send only incremental content. settings.transport "websocket" enables it and "http" disables it. The WebSocket protocol header value is responses_websockets=2026-02-06. Source: https://opencode.ai/docs/providers/ (WebSockets) and packages/ai/src/protocols/openai-responses.ts.
- Headers set on every model request (packages/core/src/session/model-request.ts):
  - x-opencode-session-id: the session id itself.
  - x-opencode-parent-session-id and x-parent-session-id: only when the session has a parentID.
  - x-session-affinity, X-Session-Id and x-opencode-session: the affinity id.
  - Later, in the model.request hook stage: User-Agent, x-opencode-project and x-opencode-client.
- Affinity rule (packages/core/src/session/affinity.ts): "The Session ID that groups model requests for provider cache routing: children share the parent's, forks the fork source's." So parentID, else fork source, else own id. A source TODO notes nested forks do not yet reuse the root cache key.
- Request kinds exist internally (primary, compaction, generate, title) and are visible to plugin hooks, but I found no header that carries the kind.

### 1.3 Caching, subagents, warming and retries

- Cache policy default "auto" places Anthropic-style breakpoints on the last tool definition, the first and last distinct system parts, and the conversation tail, within a 4 breakpoint cap. Models without explicit cache support (OpenAI implicit caching, Gemini) get no markers. Source: https://github.com/anomalyco/opencode/blob/dev/packages/ai/src/cache-policy.ts
- prompt_cache_key: on OpenAI chat it is sent only when the model's cache affinity capability allows it, because "strict providers 400 on unknown body fields". Header affinity (x-session-affinity and similar) is unaffected. The key is the affinity id clamped to 64 characters. Source: packages/ai/src/protocols/openai-chat.ts and cache-policy.ts.
- Subagents run in child sessions, always in the background, and report back when idle. Built-in subagents include general and explore. Source: https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/content/agents.mdx
- Compaction can use agents.compaction.model, can run in the background ahead of the threshold, and can use native compaction on OpenAI Responses models. Source: https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/content/compaction.mdx
- Warming (keep-warm) is off by default. When enabled it warms top-level sessions at 90 percent of the model's cache.ttl, or every 4 minutes, until 30 minutes after the last non-warming request. Subagent sessions are not warmed. A warming request appends a transient user prompt and discards the reply. Source: https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/content/warming.mdx
- Retries: exponential from 2 s capped at 10 s per gap, 10 retries, jittered. A provider retry-after is honored as a minimum, capped at 15 minutes. Timeouts retry at most 3 times. Source: https://github.com/anomalyco/opencode/blob/dev/packages/core/src/model-retry.ts
- x-should-retry: on a failed response (status 400 or higher), "true" or "false" overrides the default retryability of every error class, including RateLimit. Source: https://github.com/anomalyco/opencode/blob/dev/packages/ai/src/schema/errors.ts

### 1.4 Hooks and MCP

- Local MCP servers use stdio: "type": "local" with a command array. Remote servers use "type": "remote". Source: https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/content/mcp-servers.mdx
- Plugin hooks include tool "execute.before" (can reject with a Tool.Error) and "execute.after" (sees the result), plus session hooks context, compaction, generate, title, model.request (can change baseURL and headers), http.request, http.response, retry, and experimental WebSocket hooks. Source: https://github.com/anomalyco/opencode/blob/dev/packages/plugin/src/effect/tool.ts, packages/plugin/src/effect/session.ts and packages/core/src/plugin/hooks.ts

### 1.5 StingyRoute implications

- Tier 1 for HTTP. Read x-opencode-session-id as the lane id and the affinity headers as the cache group. A child lane is visible when x-opencode-parent-session-id is present.
- Document both V2 (providers.<id>.settings.baseURL) and V1 (provider.<id>.options.baseURL) snippets, with /v1 on the URL.
- For OpenAI Responses through OpenCode, suggest settings.transport "http" unless StingyRoute relays WebSockets.
- Budget stops: 429 with x-should-retry: false works for OpenCode.

---

## 2. Gemini CLI (google-gemini/gemini-cli)

### 2.1 Proxy and base URL wiring

- GOOGLE_GEMINI_BASE_URL "overrides the default base URL for Gemini API requests (when using gemini-api-key authentication)". It must be HTTPS unless it points to localhost, 127.0.0.1 or [::1], so http://127.0.0.1:8787 is allowed. GOOGLE_VERTEX_BASE_URL does the same for vertex-ai auth. GOOGLE_GENAI_API_VERSION overrides the API version. Source: https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/configuration.md
- Source detail: if GOOGLE_GEMINI_BASE_URL is set and no stronger auth env is set, getAuthTypeFromEnv returns AuthType.GATEWAY. In gateway mode the key is GEMINI_API_KEY or empty, and an empty key sends x-goog-api-key: "". Source: https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/core/contentGenerator.ts
- GEMINI_CLI_CUSTOM_HEADERS adds headers, parsed as comma-separated "Name: value" pairs. GEMINI_API_KEY_AUTH_MECHANISM=bearer sends Authorization: Bearer instead of x-goog-api-key. User-Agent looks like GeminiCLI/<version>/<model> (<platform>; <arch>; <surface>). Source: contentGenerator.ts and packages/core/src/utils/customHeaderUtils.ts
- Login with Google (Code Assist) and compute ADC do not use the custom base URL path. They build a Code Assist generator. Source: contentGenerator.ts.
- Code Assist endpoint: CODE_ASSIST_ENDPOINT (default https://cloudcode-pa.googleapis.com) and CODE_ASSIST_API_VERSION (default v1internal). The docs call CODE_ASSIST_ENDPOINT useful "for development and testing". Source: packages/core/src/code_assist/server.ts and docs/reference/configuration.md.

### 2.2 Wire protocol

- API key and gateway mode: native Gemini generateContent API through the Google GenAI SDK. Streaming path is /models/{model}:streamGenerateContent?alt=sse (path format confirmed in OpenCode's Gemini protocol, packages/ai/src/protocols/gemini.ts). The model is in the URL.
- Code Assist mode: POST {endpoint}/v1internal:generateContent and POST {endpoint}/v1internal:streamGenerateContent?alt=sse. The body wraps the request: { model, project, user_prompt_id, request: { contents, systemInstruction, cachedContent, tools, ..., session_id }, enabled_credit_types }. Source: packages/core/src/code_assist/server.ts and packages/core/src/code_assist/converter.ts.
- Streaming is SSE in both modes.

### 2.3 Caching, subagents and retries

- Token caching "is available for" API key and Vertex AI users, and "not available for" OAuth users because the Code Assist API does not support cached content creation. Source: https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/token-caching.md
- Subagents have their own system prompt and context loop, and can override the model through agents.overrides.<name>.modelConfig.model. Source: https://github.com/google-gemini/gemini-cli/blob/main/docs/core/subagents.md
- No session id header was found on API key requests. Code Assist requests carry session_id inside the wrapped request body.
- Retries: DEFAULT_MAX_ATTEMPTS 10, initial delay 5000 ms, max delay 30000 ms. Retryable statuses are 429, 499 and 500 to 599; 400 is never retried. Source: https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/utils/retry.ts
- Quota classification: a 429, 499 or 503 whose message matches "limit: 0" is terminal. A 400, 429 or 499 with spending-cap wording is terminal. Without details, a 429, 499 or 503 is treated as a temporary rate limit unless the message says capacity is exhausted. Retry delays also come from the google.rpc.RetryInfo detail or "Please retry in Xs" text. Source: https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/utils/googleQuotaErrors.ts
- No x-should-retry handling was found in retry.ts.

### 2.4 Hooks and MCP

- Hooks: BeforeTool, AfterTool, BeforeAgent, AfterAgent, BeforeModel, BeforeToolSelection, AfterModel, SessionStart, SessionEnd, Notification, PreCompress. Every hook input includes session_id and transcript_path. AfterTool can hide a result and replace it (decision "deny" plus reason), append additionalContext, or request a tail tool call. BeforeModel can override parts of llm_request or return a synthetic response. Source: https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md
- MCP: mcpServers in settings.json; command selects stdio, url or httpUrl select remote transports. Source: https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md

### 2.5 StingyRoute implications

- Tier 2. Add an inbound native Gemini route family: POST /v1beta/models/{model}:generateContent, :streamGenerateContent (SSE) and optionally :countTokens, with profile scoping such as /p/<profile>/v1beta/models/... Parse the model from the path. Forward x-goog-api-key or Authorization, stream SSE without buffering, and keep thoughtSignature fields intact.
- Do not try to proxy Google login traffic. It is OAuth to Code Assist with a wrapped envelope. Keep Gemini CLI subscription users on hooks and stingyroute mcp, which matches the README's current position.
- Budget stops for Gemini CLI: return a Google-shaped error body with status 429 and a message containing "limit: 0" or spending-cap wording, or a 400. Do not rely on x-should-retry.

---

## 3. Cline (cline/cline) and Roo Code (RooCodeInc/Roo-Code)

### 3.1 Cline proxy and base URL wiring

- Anthropic provider: optional "Use custom base URL". A separate "Claude Code" provider uses a Claude Max/Pro subscription through the installed Claude CLI; the docs note prompt caching is limited in that mode. Source: https://github.com/cline/cline/blob/main/docs/provider-config/anthropic.mdx
- OpenAI provider: optional Base URL for a proxy. Separate "OpenAI Codex" subscription OAuth sign-in. Source: https://github.com/cline/cline/blob/main/docs/provider-config/openai.mdx
- OpenAI Compatible provider: Base URL plus API key and model id. Source: https://github.com/cline/cline/blob/main/docs/provider-config/openai-compatible.mdx
- OpenRouter provider: optional custom base URL. Source: https://github.com/cline/cline/blob/main/docs/provider-config/openrouter.mdx
- Google Gemini provider docs list key and model only. Source code accepts a baseUrl and appends /v1beta unless the URL already ends in a version segment. Source: https://github.com/cline/cline/blob/main/docs/provider-config/google-gemini.mdx and sdk/packages/llms/src/providers/vendors/google.ts
- The current Cline SDK gateway (@cline/llms) builds providers on the Vercel AI SDK. The Anthropic vendor passes baseURL and headers to createAnthropic. The OpenAI vendor uses provider.responses(modelId), so the OpenAI provider speaks the Responses API. The OpenAI-compatible vendor uses createOpenAICompatible, which is Chat Completions. Source: sdk/packages/llms/src/providers/vendors/anthropic.ts, openai.ts and openai-compatible.ts.
- The Claude Code provider spawns the Claude CLI, which authenticates from its own credential store. Source: sdk/packages/llms/src/providers/builtins.ts.

### 3.2 Cline headers and session identity

- Default Cline headers: HTTP-Referer https://cline.bot, X-Title Cline, X-IS-MULTIROOT, X-CLIENT-TYPE, plus User-Agent Cline/<version>, X-CLIENT-VERSION, X-PLATFORM and X-PLATFORM-VERSION. Source: sdk/packages/llms/src/providers/cline-client-headers.ts and request-headers.ts.
- Session id on the wire is provider-specific: X-Task-ID only for Cline billing providers (cline, cline-pass); session_id plus originator: cline and ChatGPT-Account-Id for openai-codex; x-opencode-session for opencode-go. Other providers get only stored, config or session header layers if the user set them. Source: request-headers.ts.
- Sticky sessions: OpenRouter gets body session_id from request metadata sessionId; opencode-go gets header x-opencode-session. Source: sdk/packages/llms/src/providers/builtins.ts and ai-sdk.ts (resolveStickySession).

### 3.3 Cline caching, subagents, schedules and retries

- Prompt cache: Cline marks the last text part of the last user message with Anthropic-style cache_control for Anthropic-compatible and Qwen routes. Bedrock gets a cache point on the last user message. Source: sdk/packages/llms/src/providers/ai-sdk.ts and routing/anthropic-compatible.ts.
- Subagents (spawn_agent) run in the CLI and Desktop, not in the VS Code or JetBrains extensions. Agent teams start with /team. Source: docs/features/subagents.mdx and docs/cli/agent-teams.mdx.
- Scheduled agents run on cron through the hub and persist across restarts. Source: docs/cli/scheduling.mdx.
- Retries: retryable statuses are 408, 409, 425, 429, 500, 502, 503, 504 and 529, and any 5xx. Request-start retries honor retry-after. Source: sdk/packages/llms/src/providers/error-classification.ts and ai-sdk.ts. No x-should-retry handling was found in those files.

### 3.4 Cline hooks and MCP

- MCP supports local stdio servers (command plus args) and remote transports. Source: docs/mcp/mcp-overview.mdx and sdk/packages/core/src/extensions/mcp/client.ts.
- Plugins expose beforeRun, afterRun, beforeModel (can change messages, tools or options), afterModel, beforeTool (skip or replace input), afterTool (can replace result) and onEvent. Source: docs/sdk/plugins.mdx.

### 3.5 Roo Code

- The README says: "The Roo Code Extension was shut down on May 15th." It recommends Zoo Code (community fork, Zoo-Code-Org/Zoo-Code, active, about 2.2k stars) and Cline. The GitHub repo is archived. Source: https://github.com/RooCodeInc/Roo-Code
- For completeness, the final code used anthropicBaseUrl for the Anthropic client, openAiBaseUrl (default https://api.openai.com/v1) with Chat Completions, and googleGeminiBaseUrl through httpOptions.baseUrl. It placed cache_control on the system prompt and on the last and second-to-last user messages. Default headers were HTTP-Referer, X-Title: Roo Code and User-Agent RooCode/<version>. Source: src/api/providers/anthropic.ts, openai.ts, gemini.ts and constants.ts.

### 3.6 StingyRoute implications

- Tier 1. Cline works through the Anthropic custom base URL (http://127.0.0.1:8787), the OpenAI base URL or the OpenAI Compatible base URL (http://127.0.0.1:8787/v1). Note that the OpenAI provider uses /v1/responses, which StingyRoute serves in stateless mode.
- Detect Cline by User-Agent Cline/ or X-CLIENT-TYPE. Do not expect a session id unless the user adds one through custom headers.
- Budget stops: Cline retries 429 and 529 regardless of x-should-retry as far as the reviewed code shows, so a budget stop should use a non-retryable 4xx (for example 402 or 403) with a clear message, or accept up to the retry budget.
- Roo Code: Tier 3. Mention Zoo Code only as a possible later check.

---

## 4. OpenClaw (openclaw/openclaw)

### 4.1 Proxy and base URL wiring

- Config file: ~/.openclaw/openclaw.json, JSON5. Source: https://github.com/openclaw/openclaw/blob/main/docs/gateway/configuration.md
- models.providers.<id> defines a custom provider or points a known provider at a proxy: baseUrl, api, optional auth, headers and models[]. Documented api values include "openai-completions" and "anthropic-messages". auth: "none" works only with openai-completions. Source: https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md
- Loopback base URLs are allowed: "Model requests can always reach the exact scheme://host:port in your configured baseUrl, including loopback". Source: same page.
- Custom endpoint shaping: an endpoint is custom when its host is not the provider's own. On openai-completions, OpenClaw never sends the developer role and leaves out service_tier, store, prompt-cache hints and attribution headers. On anthropic-messages, it does not send its default Anthropic beta headers unless set in models.providers.<id>.headers["anthropic-beta"]. Source: same page, "Requests to custom endpoints".
- Responses prompt_cache_key is stripped on proxy-like endpoints unless compat.supportsPromptCacheKey is true. Source: https://github.com/openclaw/openclaw/blob/main/src/agents/provider-attribution.ts
- Claude subscription: the claude-cli backend runs the installed Claude Code, which owns its login. "Agent turns never read or forward its tokens." Source: https://github.com/openclaw/openclaw/blob/main/docs/gateway/cli-backends.md. To put that traffic through StingyRoute, configure Claude Code itself (ANTHROPIC_BASE_URL), not OpenClaw's models.providers.

### 4.2 Wire protocol and headers

- API dialects follow the api field: openai-completions means POST {baseUrl}/chat/completions, anthropic-messages means the Anthropic Messages API. Responses dialects exist for OpenAI (openai-responses, openai-chatgpt-responses). Source: custom providers page and provider-attribution.ts.
- Attribution headers are applied only on verified native endpoints: OpenRouter gets HTTP-Referer, X-OpenRouter-Title and X-OpenRouter-Categories; Google gets x-goog-api-client; native OpenAI gets originator, version and User-Agent. Custom endpoints are classed "custom". Source: provider-attribution.ts.
- Session headers: x-opencode-session is added only when the base URL host is opencode.ai. x-session-affinity is added on Anthropic requests only when compat sendSessionAffinityHeaders is on (Fireworks or Cloudflare AI Gateway Anthropic) and cache control applies. Source: packages/ai/src/transports/session-affinity.ts and packages/ai/src/providers/anthropic.ts.
- OpenClaw can compute an OpenAI prompt_cache_key as openclaw- plus a 32 hex char hash of agentId, provider, api, baseUrl, modelId and auth profile. That key is per agent and model, not per conversation. Source: src/agents/embedded-agent-runner/run/session-boundary-prompt-cache-key.ts.

### 4.3 Caching, heartbeats, cron and retries

- Cache retention can be none, short or long through extra params cacheRetention, with legacy cacheControlTtl 5m or 1h. Direct Anthropic defaults to short. Google explicit cached content can be set with cachedContent. Source: src/agents/embedded-agent-runner/prompt-cache-retention.ts.
- Heartbeats are now automation jobs. Doctor converts old heartbeat settings. A new install has one "Proactive check" job, off by default, every 30 minutes in the agent's main conversation, waiting until idle. Source: https://github.com/openclaw/openclaw/blob/main/docs/gateway/heartbeat.md
- Automation session styles: main (owning agent's main session), isolated (dedicated cron:<jobId>), current (child run of the creating conversation), session:custom-id. Isolated jobs run a fresh turn. Jobs can override model and fallbacks, and --light-context skips workspace bootstrap files. Source: https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/payloads.md
- Sub-agents run in their own sessions, start without the parent chat history by default, and can use agents.defaults.subagents.model. Source: https://github.com/openclaw/openclaw/blob/main/docs/tools/subagents.md
- Model retries: temporary rate limits up to 15 retries; other temporary failures up to 8 retries within 90 seconds; waits grow up to 60 seconds for rate limits. Provider waits are honored up to retry.provider.maxRetryDelayMs (default 60000). Subscription, daily, weekly or monthly quota exhaustion moves to the next auth profile or model at once. Billing, authentication or refusal errors are not retried on the same account and model. Source: https://github.com/openclaw/openclaw/blob/main/docs/concepts/retry.md
- Retry-after parsing reads retry-after and retry-after-ms. Source: packages/ai/src/internal/retry-after.ts.

### 4.4 Hooks and MCP

- MCP: local stdio servers and remote SSE or Streamable HTTP. Source: https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/transports.md
- Plugin hooks include before_tool_call, after_tool_call, tool_result_persist (returns { message } to replace a tool result before it is persisted), before_model_request (its returned payload is what OpenClaw sends; off by default behind plugins.entries.<id>.hooks.allowModelRequest), llm_input, llm_output, before_compaction and after_compaction. before_agent_reply can be limited to triggers cron, heartbeat or user. Source: docs/plugins/hooks/reference.md, docs/plugins/hooks/tool-policy.md, docs/plugins/hooks/prompt-and-session.md and docs/plugins/hooks.md.

### 4.5 StingyRoute implications

- Tier 1 for HTTP transport with API keys, Tier 2 for identity. Traffic reaches StingyRoute, but session, subagent and cron lane labels usually cannot be read from headers. Use idle-gap detection per client, model and credential to label likely scheduled wakes, as already proposed for Wave 3.
- Tell users that pointing OpenClaw at a custom base URL drops some cache hints, and that compat.supportsPromptCacheKey: true keeps prompt_cache_key on Responses if StingyRoute forwards it.
- Budget stops: a plain 429 can be retried up to 15 times and then fail over. Prefer an error OpenClaw treats as billing or quota exhaustion, and verify the exact classification with a smoke test before documenting it.

---

## 5. OpenHands (OpenHands/OpenHands app; runtime in OpenHands/software-agent-sdk)

All-Hands-AI/OpenHands redirects to OpenHands/OpenHands. The agent runtime and LLM layer live in OpenHands/software-agent-sdk.

### 5.1 Proxy and base URL wiring

- LLM.base_url is the "Custom API base URL". extra_headers are "Optional HTTP headers to forward to LiteLLM requests". api_mode is auto, chat or responses. auth_type is api_key or subscription, with subscription_vendor openai. Source: https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-sdk/openhands/sdk/llm/llm.py
- The app UI exposes Custom Model and Base URL under Advanced LLM settings. Source: https://docs.openhands.dev/openhands/usage/settings/llm-settings
- OpenHands uses LiteLLM, so the provider prefix on the model name decides the dialect (for example anthropic/ or openai/).

### 5.2 Wire protocol and identity

- Chat Completions and Responses transports both exist (_chat_transport.py, _responses_transport.py). Streaming requests set stream_options include_usage.
- A conversation-owned call context carries session_id internally. I found no code that puts it on the wire as a header. Source: openhands-sdk/openhands/sdk/llm/call_context.py.
- The OpenHands hosted LLM proxy requires the leading system text to start with the OpenHands identity string and rejects others with 403. This only applies to that hosted proxy, not to StingyRoute. Source: llm.py (_apply_proxy_system_identity).

### 5.3 Caching and retries

- caching_prompt defaults to true. Breakpoints: the first system block (static part only when the system message has a static and dynamic block) and the last content item of the last user or tool message. Gemini is excluded from extending the cache this way. If the provider says the prompt is too small to cache, OpenHands retries with caching_prompt false. Source: llm.py.
- Retries: num_retries default 5, retry_multiplier 8, retry_min_wait 8 s, retry_max_wait 64 s. A longer provider Retry-After stops retries. Retried exceptions include RateLimitError, ServiceUnavailableError, InternalServerError, BadGatewayError, APIConnectionError and timeouts. Source: llm.py.

### 5.4 Hooks and MCP

- Hooks: PreToolUse, PostToolUse, UserPromptSubmit, SessionStart, SessionEnd, Stop. Hook scripts get JSON on stdin including session_id. Output supports decision allow or deny, reason, additionalContext and continue; exit code 2 blocks. Source: openhands-sdk/openhands/sdk/hooks/types.py and executor.py.
- MCP transports: stdio, http, streamable-http, sse. Source: openhands-sdk/openhands/sdk/mcp/config.py.

### 5.5 StingyRoute implications

- Tier 1 for transport. Set base_url to http://127.0.0.1:8787 (Anthropic prefix models) or http://127.0.0.1:8787/v1 depending on dialect, and verify the exact suffix with a smoke test because LiteLLM builds paths per provider.
- No session header, so session grouping needs heuristics.
- Budget stops: avoid long Retry-After values; a wait above retry_max_wait stops retries, but a non-retryable status is cleaner.

---

## 6. Bonus runtimes

### 6.1 Goose (aaif-goose/goose; block/goose redirects here)

- OpenAI provider: OPENAI_HOST is the custom endpoint root and OPENAI_BASE_PATH defaults to v1/chat/completions. OPENAI_CUSTOM_HEADERS adds headers. Anthropic provider asks for ANTHROPIC_HOST. Custom providers use engine openai, anthropic or ollama, with base_url and headers in the provider JSON. Source: https://github.com/aaif-goose/goose/blob/main/documentation/docs/getting-started/providers.md
- Goose adds agent-session-id to provider requests (also agent-working-dir and agent-tool-call-request-id are defined for MCP metadata), with an optional session header name override. Source: crates/goose/src/session_context.rs, crates/goose/src/providers/anthropic_def.rs and crates/oi-kit-agent/src/mcp/client.rs.
- Anthropic format puts cache_control on the last tool spec and message blocks. Source: crates/oi-kit-provider-types/src/formats/anthropic.rs.
- Hooks include PreToolUse, PreToolUseResult, PostToolUse and PostToolUseFailure, in a Claude-style hooks format. Source: crates/goose/src/hooks/mod.rs.
- Tier 1. agent-session-id is a clean session key for Goose.

### 6.2 Aider (Aider-AI/aider)

- OPENAI_API_BASE or --openai-api-base sets the API base URL. --cache-prompts enables prompt caching and defaults to false. Source: aider/website/docs/llms/openai-compat.md and aider/website/docs/config/options.md.
- Latest GitHub release is v0.86.0 from August 9, 2025, and the last push was May 22, 2026. No MCP files exist in the repo tree.
- Tier 1 for transport, low priority. No MCP read_blob path.

### 6.3 Pi (earendil-works/pi; badlogic/pi-mono redirects here)

- models.json in the agent directory (default ~/.pi/agent) configures compatible endpoints with baseUrl and api (for example openai-completions). To route a built-in provider through a proxy, set only its baseUrl, for example "anthropic": { "baseUrl": "https://proxy.example.com/v1" }. Source: https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md and docs/configuration.md.
- Responses requests send session affinity headers when a session id exists: x-session-id for the OpenRouter format, otherwise session-id for the OpenAI format plus x-client-request-id. prompt_cache_key is the session id clamped to the OpenAI limit. Source: packages/ai/src/api/openai-responses.ts.
- MCP over stdio or Streamable HTTP. Source: packages/coding-agent/docs/mcp.md.
- Tier 1.

### 6.4 Claude Agent SDK and OpenAI Agents SDK

- Claude Agent SDK runs Claude Code as a subprocess. The env option can set ANTHROPIC_BASE_URL. In TypeScript, env replaces the subprocess environment, so PATH and credentials must be spread in. Source: https://code.claude.com/docs/en/agent-sdk/configuration.md. Behavior is otherwise the Claude Code gateway protocol already documented.
- OpenAI Agents SDK: OPENAI_BASE_URL for HTTP, OPENAI_WEBSOCKET_BASE_URL for the Responses WebSocket, or set_default_openai_client(AsyncOpenAI(base_url=...)). Source: https://openai.github.io/openai-agents-python/config/
- Both are Tier 1 at the protocol level.

---

## 7. Compatibility matrix

| Runtime | Base URL wiring | Inbound dialect at StingyRoute | Session or lane signal on the wire | Retry stop signal | MCP stdio | Tool hooks | Tier |
| :- | :- | :- | :- | :- | :- | :- | :- |
| OpenCode V2 | providers.<id>.settings.baseURL | Anthropic /v1/messages, Chat Completions, Responses, optional Responses WebSocket | x-opencode-session-id, parent ids, affinity headers | x-should-retry honored | Yes | Yes, tool execute.before/after | 1 |
| OpenCode V1 | provider.<id>.options.baseURL | Same HTTP dialects | Not checked in V1 source | Not checked | Yes | Yes | 1 |
| Gemini CLI (API key) | GOOGLE_GEMINI_BASE_URL, GEMINI_CLI_CUSTOM_HEADERS | Native Gemini /v1beta/models/{model}:streamGenerateContent?alt=sse | None found | No x-should-retry; 400 not retried; "limit: 0" terminal | Yes | Yes, BeforeTool/AfterTool and model hooks | 2 |
| Gemini CLI (Google login) | CODE_ASSIST_ENDPOINT (dev/testing) | Code Assist /v1internal envelope with OAuth | session_id in wrapped body | Same retry code | Yes | Yes | 3 for proxying |
| Cline | Custom base URL per provider | Anthropic Messages, Responses (OpenAI provider), Chat Completions (OpenAI Compatible), Gemini native | Only for Cline billing, Codex, OpenCode Go, OpenRouter body session_id | retry-after honored; no x-should-retry found | Yes | Yes, plugin hooks | 1 |
| Roo Code | anthropicBaseUrl, openAiBaseUrl, googleGeminiBaseUrl | Same as Cline historically | None found | Not checked | Not checked | Not checked | 3, shut down |
| OpenClaw | models.providers.<id>.baseUrl and api | openai-completions, anthropic-messages, Responses | Usually none on custom endpoints | Up to 15 rate-limit retries, then failover | Yes | Yes, plugin hooks | 1 transport, 2 identity |
| OpenHands | LLM.base_url, extra_headers | LiteLLM dialects: Chat Completions, Responses, Anthropic | None found on wire | Retry-After above max wait stops retries | Yes | Yes, PreToolUse/PostToolUse | 1 |
| Goose | OPENAI_HOST plus OPENAI_BASE_PATH, ANTHROPIC_HOST, custom provider JSON | Chat Completions, Anthropic Messages | agent-session-id | Not checked | Yes | Yes | 1 |
| Aider | OPENAI_API_BASE, --openai-api-base | Chat Completions or provider SDK | None found | Not checked | No | No | 1, low priority |
| Pi | models.json providers.<id>.baseUrl | Chat Completions, Responses, Anthropic, Google | x-session-id or session-id plus x-client-request-id on some formats; prompt_cache_key | Not checked | Yes | Extensions | 1 |
| Claude Agent SDK | env ANTHROPIC_BASE_URL | Anthropic Messages | Claude Code headers | Claude Code rules | Yes | Yes | 1 |
| OpenAI Agents SDK | OPENAI_BASE_URL or custom client | Responses, optional WebSocket | Depends on client settings | OpenAI SDK rules | Yes | SDK hooks | 1 |

---

## 8. Recommendations ordered by ROI and effort

1. **Header auto-detection table (small, high ROI).** Classify the client and lane from headers already sent:
   - OpenCode V2: x-opencode-session-id as lane, affinity headers as cache group, x-opencode-parent-session-id marks a child lane. Check this before treating x-opencode-session as a generic session id, because Cline and OpenClaw also send x-opencode-session to OpenCode Go or opencode.ai.
   - Goose: agent-session-id.
   - Pi: x-session-id, session-id, x-client-request-id when present.
   - Cline: User-Agent Cline/ or X-CLIENT-TYPE for client detection; X-Task-ID only on Cline billing routes.
   - Gemini CLI: User-Agent starting with GeminiCLI.
   - Fall back to x-stingyroute-role and existing Claude Code and Codex headers as already designed.
2. **Client setup snippets and stingyroute doctor (small, high ROI).** Print or check per-runtime config: OpenCode V2 and V1 JSON, Cline provider base URLs, OpenClaw models.providers entry, OpenHands base_url, Goose OPENAI_HOST and OPENAI_BASE_PATH, Pi models.json, Aider OPENAI_API_BASE, Gemini CLI GOOGLE_GEMINI_BASE_URL. doctor can check that the configured URL suffix matches the dialect (/v1 for Anthropic and OpenAI clients, no /v1beta duplication for Gemini) and warn when OpenCode Responses WebSocket transport is enabled.
3. **Per-client non-retryable budget errors (small to medium, high ROI).** Keep 429 plus x-should-retry: false for Claude Code and OpenCode. For Gemini CLI use a Google-shaped error with "limit: 0" or spending-cap wording, or a 400. For Cline and OpenClaw, verify with a smoke test which status and body stop retries without triggering failover loops, and default to a non-retryable 4xx if unsure. Never return 529 to clients that retry all 5xx.
4. **Gemini native inbound passthrough (medium, medium ROI).** Add /v1beta/models/{model}:generateContent, :streamGenerateContent and :countTokens, plus /p/<profile>/ variants. Read the model from the path, accept x-goog-api-key and Authorization, pass SSE through untouched, and keep thoughtSignature. Route only API key or gateway auth. Leave Google login users on hooks and MCP.
5. **Scheduled wake detection without session ids (small, medium ROI).** For OpenClaw, Cline and OpenHands, label likely automation or cron wakes by idle gap per client, model and credential, and show them separately. Do not offload main-session wakes.
6. **OpenRouter session_id stickiness for these runtimes (small).** When StingyRoute forwards to OpenRouter and the client sent a session signal (OpenCode affinity, Goose agent-session-id, Pi session headers), map it to OpenRouter session_id if the body does not already carry one. Only add it on a cold first request of a session so later turns stay byte-identical.
7. **Skip for now (Tier 3).** Roo Code (shut down), Gemini CLI Google login proxying (OAuth Code Assist envelope), and Aider-specific work beyond the setup snippet.

---

## 9. Open questions for a smoke test

- Does StingyRoute's current /v1/responses accept the shapes Cline's OpenAI provider and OpenCode Responses send, including hosted tools if enabled?
- Does OpenCode enable Responses WebSocket by default for a custom baseURL on the OpenAI provider? The docs say built-in providers opt in by their own policy.
- Which exact status and body make OpenClaw and Cline stop retrying a budget error?
- Does LiteLLM in OpenHands append /v1 itself for each provider prefix, which decides whether OpenHands should use http://127.0.0.1:8787 or http://127.0.0.1:8787/v1?

---

## 10. Source list

- https://opencode.ai/docs/providers/
- https://opencode.ai/docs/config/
- https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/v1/content/providers.mdx
- https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/content/claude-agent.mdx
- https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/content/agents.mdx
- https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/content/compaction.mdx
- https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/content/warming.mdx
- https://github.com/anomalyco/opencode/blob/dev/services/site/src/docs/content/mcp-servers.mdx
- https://github.com/anomalyco/opencode/blob/dev/packages/core/src/session/model-request.ts
- https://github.com/anomalyco/opencode/blob/dev/packages/core/src/session/affinity.ts
- https://github.com/anomalyco/opencode/blob/dev/packages/core/src/model-retry.ts
- https://github.com/anomalyco/opencode/blob/dev/packages/ai/src/schema/errors.ts
- https://github.com/anomalyco/opencode/blob/dev/packages/ai/src/cache-policy.ts
- https://github.com/anomalyco/opencode/blob/dev/packages/ai/src/protocols/anthropic-messages.ts
- https://github.com/anomalyco/opencode/blob/dev/packages/ai/src/protocols/openai-chat.ts
- https://github.com/anomalyco/opencode/blob/dev/packages/ai/src/protocols/openai-responses.ts
- https://github.com/anomalyco/opencode/blob/dev/packages/ai/src/protocols/gemini.ts
- https://github.com/anomalyco/opencode/blob/dev/packages/plugin/src/effect/tool.ts
- https://github.com/anomalyco/opencode/blob/dev/packages/plugin/src/effect/session.ts
- https://github.com/anomalyco/opencode/blob/dev/CHANGELOG.md
- https://github.com/google-gemini/gemini-cli/blob/main/docs/reference/configuration.md
- https://github.com/google-gemini/gemini-cli/blob/main/docs/get-started/authentication.mdx
- https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/token-caching.md
- https://github.com/google-gemini/gemini-cli/blob/main/docs/core/subagents.md
- https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md
- https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md
- https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/core/contentGenerator.ts
- https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/utils/customHeaderUtils.ts
- https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/code_assist/server.ts
- https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/code_assist/converter.ts
- https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/utils/retry.ts
- https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/utils/googleQuotaErrors.ts
- https://github.com/cline/cline/blob/main/docs/provider-config/anthropic.mdx
- https://github.com/cline/cline/blob/main/docs/provider-config/openai.mdx
- https://github.com/cline/cline/blob/main/docs/provider-config/openai-compatible.mdx
- https://github.com/cline/cline/blob/main/docs/provider-config/openrouter.mdx
- https://github.com/cline/cline/blob/main/docs/provider-config/google-gemini.mdx
- https://github.com/cline/cline/blob/main/docs/mcp/mcp-overview.mdx
- https://github.com/cline/cline/blob/main/docs/sdk/plugins.mdx
- https://github.com/cline/cline/blob/main/docs/features/subagents.mdx
- https://github.com/cline/cline/blob/main/docs/cli/scheduling.mdx
- https://github.com/cline/cline/blob/main/sdk/packages/llms/src/providers/request-headers.ts
- https://github.com/cline/cline/blob/main/sdk/packages/llms/src/providers/cline-client-headers.ts
- https://github.com/cline/cline/blob/main/sdk/packages/llms/src/providers/builtins.ts
- https://github.com/cline/cline/blob/main/sdk/packages/llms/src/providers/ai-sdk.ts
- https://github.com/cline/cline/blob/main/sdk/packages/llms/src/providers/vendors/openai.ts
- https://github.com/cline/cline/blob/main/sdk/packages/llms/src/providers/vendors/openai-compatible.ts
- https://github.com/cline/cline/blob/main/sdk/packages/llms/src/providers/vendors/google.ts
- https://github.com/cline/cline/blob/main/sdk/packages/llms/src/providers/error-classification.ts
- https://github.com/RooCodeInc/Roo-Code
- https://github.com/RooCodeInc/Roo-Code/blob/main/src/api/providers/anthropic.ts
- https://github.com/RooCodeInc/Roo-Code/blob/main/src/api/providers/openai.ts
- https://github.com/RooCodeInc/Roo-Code/blob/main/src/api/providers/gemini.ts
- https://github.com/openclaw/openclaw/blob/main/docs/gateway/configuration.md
- https://github.com/openclaw/openclaw/blob/main/docs/concepts/model-providers/custom-providers.md
- https://github.com/openclaw/openclaw/blob/main/docs/concepts/retry.md
- https://github.com/openclaw/openclaw/blob/main/docs/gateway/heartbeat.md
- https://github.com/openclaw/openclaw/blob/main/docs/automation/cron-jobs/payloads.md
- https://github.com/openclaw/openclaw/blob/main/docs/gateway/cli-backends.md
- https://github.com/openclaw/openclaw/blob/main/docs/tools/subagents.md
- https://github.com/openclaw/openclaw/blob/main/docs/cli/mcp/transports.md
- https://github.com/openclaw/openclaw/blob/main/docs/plugins/hooks/reference.md
- https://github.com/openclaw/openclaw/blob/main/docs/plugins/hooks/tool-policy.md
- https://github.com/openclaw/openclaw/blob/main/docs/plugins/hooks/prompt-and-session.md
- https://github.com/openclaw/openclaw/blob/main/src/agents/provider-attribution.ts
- https://github.com/openclaw/openclaw/blob/main/src/agents/embedded-agent-runner/run/session-boundary-prompt-cache-key.ts
- https://github.com/openclaw/openclaw/blob/main/src/agents/embedded-agent-runner/prompt-cache-retention.ts
- https://github.com/openclaw/openclaw/blob/main/packages/ai/src/transports/session-affinity.ts
- https://github.com/openclaw/openclaw/blob/main/packages/ai/src/providers/anthropic.ts
- https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-sdk/openhands/sdk/llm/llm.py
- https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-sdk/openhands/sdk/llm/call_context.py
- https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-sdk/openhands/sdk/hooks/types.py
- https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-sdk/openhands/sdk/hooks/executor.py
- https://github.com/OpenHands/software-agent-sdk/blob/main/openhands-sdk/openhands/sdk/mcp/config.py
- https://docs.openhands.dev/openhands/usage/settings/llm-settings
- https://github.com/aaif-goose/goose/blob/main/documentation/docs/getting-started/providers.md
- https://github.com/aaif-goose/goose/blob/main/crates/goose/src/session_context.rs
- https://github.com/aaif-goose/goose/blob/main/crates/goose/src/providers/anthropic_def.rs
- https://github.com/aaif-goose/goose/blob/main/crates/oi-kit-agent/src/mcp/client.rs
- https://github.com/aaif-goose/goose/blob/main/crates/goose/src/hooks/mod.rs
- https://github.com/Aider-AI/aider/blob/main/aider/website/docs/llms/openai-compat.md
- https://github.com/Aider-AI/aider/blob/main/aider/website/docs/config/options.md
- https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md
- https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/configuration.md
- https://github.com/earendil-works/pi/blob/main/packages/ai/src/api/openai-responses.ts
- https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md
- https://code.claude.com/docs/en/agent-sdk/configuration.md
- https://openai.github.io/openai-agents-python/config/
