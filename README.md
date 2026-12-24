<p align="center">
  <img src="assets/logo.svg" width="64" height="64" alt="StingyRoute coin logo" />
</p>

<h1 align="center">StingyRoute</h1>

<p align="center">
  A local proxy that sits between your coding agent and the model providers you already use, and spends less to get the same work done.
</p>

<p align="center">
  <b>Node.js 20+</b> &nbsp;·&nbsp; <b>0 npm dependencies</b> &nbsp;·&nbsp; <b>MIT</b>
</p>

StingyRoute keeps prompt prefixes cache-stable, slims bulky tool output, and stops identical tool-call loops before they burn quota. Your API keys stay on your machine.

## Quick start

```bash
git clone https://github.com/OrhoDev/stingyroute.git
cd stingyroute
node ./bin/stingyroute.js init
node ./bin/stingyroute.js start
```

The proxy listens on `http://127.0.0.1:8787`, and the dashboard is at `http://127.0.0.1:8787/`.

Setting this up with a coding agent? Point it at [`docs/install.txt`](docs/install.txt) and it can do the install and client setup in one go.

`init` asks which mode you want and for the provider keys you have. It writes `~/.stingyroute/.env` (mode 0600 on POSIX) and `~/.stingyroute/providers.json`, enables only the providers whose keys you entered, and prints paste-ready client settings.

Config lookup order:

1. `~/.stingyroute/providers.json` and `~/.stingyroute/.env` by default
2. With `--local`, `./providers.json` and `./.env` are preferred, then the home files

Copy `providers.json.example` and `.env.example` if you prefer to edit by hand. `.env` is hidden and gitignored, so it will not show up beside `.env.example`. `stingyroute start` prints the env file it loaded. Never commit real keys.

Windows users can double-click `start-stingyroute.bat`.

## Two modes

1. **Free-first / free-only.** Ride `$0` free tiers with a TPM/RPM/TPD/RPD waterfall. `free-first` uses free providers first and falls back to paid only when free capacity is gone. `free-only` is a hard `$0` lock: paid providers are skipped.
2. **Paid-only.** Keep the same strong paid model and spend less on it. Free providers are skipped, so there are no silent quality downgrades.

Profiles can also set `routingMode` to `free-first`, `free-only`, or `paid-only`.

## Benchmark

On 23 December 2026, a paid A/B eval (`scripts/eval-quality.js`) ran the same six exact-recall tasks twice on `deepseek/deepseek-v4-flash` through OpenRouter, in `paid-only` mode.

| | Without compression | With compression |
| --- | --- | --- |
| Settings | `compression: off`, `outputStyle: off` | `compression: aggressive`, `outputStyle: terse` |
| Tasks passed | 6/6 | 6/6 |
| Tokens sent | 15,375 | 8,245 |
| Cost (OpenRouter `usage.cost`) | `$0.00145` | `$0.00075` |

With compression on, the model was sent **46% fewer tokens** and the cost was **48% lower**, with the same 6/6 score. The run with compression missed no fact that the run without it got right.

The big savings came from noisy HTML and ANSI logs. File reads and some JSON stayed slightly larger with compression, because those paths keep source text as it is and terse adds one system line.

This is one run on one model. It is not a guarantee for every model, prompt, or provider.

## What it does

- OpenAI-compatible `POST /v1/chat/completions`, Anthropic-compatible `POST /v1/messages`, and stateless `POST /v1/responses`
- Send `auto`, `free`, or a real model name such as `claude-opus-5-5`, `deepseek/deepseek-v4-flash`, or `gemini-3.5-flash-lite`. Optional preset profiles such as `cheap-smart`, `cheap-high`, `browser`, `coding`, `auto-terse`, and `cheap-vision` still work as aliases.
- Free-tier RPM/TPM/RPD/TPD sliding windows, shared `quotaGroup` pools, and `Retry-After` cooldowns
- Daily paid spend caps per agent and per profile
- Cache-safe request cleanup: stable tool order, narrow volatile-line relocation, secret redaction on logging free tiers
- Tier-aware compression: aggressive DOM/JSON slimming on cheap profiles, light JSON minify on coding profiles
- Loop circuit-breaker for repeated identical tool calls
- Live dashboard at `http://127.0.0.1:8787/`: savings, paid spend, tokens, free and cache rates, provider waterfall, a request feed, and a local-only Config editor for profiles, provider limits, and optimizer settings. `stingyroute stats` prints the same ledger in the terminal.
- Hooks, a local MCP server, and a clipboard slimmer for tools that don't go through a custom base URL

The dashboard's **Saved** figure compares against the **Shadow Bill**, which prices the original unoptimized request at the configured baseline `SHADOW_BILL_INPUT_PER_1M` / `SHADOW_BILL_OUTPUT_PER_1M` (defaults `$0.50` input and `$2.00` output per 1M tokens). That baseline is a comparison yardstick, not any model's list price.

StingyRoute does **not** invent free quota. Provider limits change by account, region, and date. Treat the numbers in `providers.json.example` as conservative starting points and confirm them in each provider console.

## Works with

**Clients**

| Client | How to connect |
| --- | --- |
| OpenAI-compatible clients, Cline, OpenCode, Aider | Base URL `http://127.0.0.1:8787/v1` |
| Claude Code | `ANTHROPIC_BASE_URL=http://127.0.0.1:8787` plus `ANTHROPIC_AUTH_TOKEN` |
| Codex CLI | Custom provider with `wire_api = "responses"`, function tools only |
| Cursor / Grok Build | `stingyroute start --tunnel`, because these editors reject localhost addresses |
| OpenBot Desktop | `http://127.0.0.1:8787/v1` directly. OpenBot Cloud needs `--tunnel`. |
| Claude Desktop, GitHub Copilot, Antigravity CLI, Gemini CLI | Hooks and/or the local MCP server (see [Hooks, MCP, and clip](#hooks-mcp-and-clip)) |

**Providers**

| Provider | Base URL | Notes |
| --- | --- | --- |
| Gemini AI Studio | `https://generativelanguage.googleapis.com/v1beta/openai` or native `.../v1beta` | Free-tier quotas vary by key and region. Native dialect strips `$schema` / `strict` / `additionalProperties` when `stripStrictSchema` is true and preserves `thoughtSignature` on tool calls. |
| Vaaya | `https://vaaya.ai/api/llm/v1` | Not `api.vaaya.ai`. Default free model is `deepseek/deepseek-v4.1-flash:free`. The older `deepseek/deepseek-v4-flash:free` alias still works, as does `vaaya/free`. Shared free pool, `resetUtcHour: 18.5` (midnight IST), `maxBodyBytes: 524288`, `maxOutputTokens: 8192`. `vaaya-vision-free` uses `quotaGroup: "vaaya-free"`. Example `mayLogOrTrain` is false. |
| Groq | `https://api.groq.com/openai/v1` | Example free limits for `openai/gpt-oss-120b`: `rpmLimit` 10, `rpdLimit` 100, `tpmLimit` 8000, `tpdLimit` 200000. HTTP 400 if `logprobs`, `logit_bias`, `top_logprobs`, or `messages[].name` are present, or if `n !== 1`. |
| OpenRouter | `https://openrouter.ai/api/v1` | Prefer `openrouter/free` over a stale hardcoded `:free` slug. Sticky routing hashes the first system/developer message and the first non-system message. `explicitCacheControl` attaches `cache_control`. Privacy-sensitive profiles can set `extraBody.provider.zdr = true`. |
| DeepSeek | `https://api.deepseek.com` | Automatic prefix cache; usage may report `prompt_cache_hit_tokens` or `prompt_tokens_details.cached_tokens`. |
| Anthropic | `https://api.anthropic.com` | Upstream dialect uses `x-api-key` and `anthropic-version: 2023-06-01`. |
| OpenAI | `https://api.openai.com/v1` | Configured as `openai-paid` in `providers.json.example`. |
| Ollama | `http://127.0.0.1:11434/v1` | Disabled example entry for a local model. LM Studio works the same way. |

Edit model ids before relying on them. Catalogs move.

`quotaGroup` lets several models on one free account share a single rolling quota pool.

Free-tier providers marked `mayLogOrTrain: true` get secret redaction when `redactSecretsOnFreeTiers` is enabled. That is a best-effort scrub of obvious key patterns, not a guarantee that a prompt is safe to send to a logging tier. The `coding` profile sets `excludeTrainingFree: true` so those providers are skipped.

Provider details and harness hook contracts are in [`REFERENCE.md`](REFERENCE.md).

## CLI

| Command | Purpose |
| --- | --- |
| `stingyroute init` | Interactive key wizard and home-directory config |
| `stingyroute start [--port 8787] [--host 127.0.0.1] [--tunnel] [--local]` | Run the proxy |
| `stingyroute stats` | ASCII spend, cache, and free-tier summary |
| `stingyroute doctor` | Live 1-token ping of every enabled provider |
| `stingyroute sync` | Refresh the OpenRouter `$0` catalog and warn about dead slugs |
| `stingyroute add` | Interactive wizard for a custom provider endpoint |
| `stingyroute models <providerId-or-baseUrl> [--search <term>] [--dialect openai\|gemini\|anthropic]` | List models from a configured provider or raw URL |
| `stingyroute clean-memory <file> [--dry-run] [--apply] [--merge] [--stale-days 30]` | Audit a memory file; `--apply` writes only after a `.bak` backup |
| `stingyroute hook --target <name> [pre-tool\|post-tool]` | Subscription-safe lifecycle hook for one harness |
| `stingyroute mcp` | Local stdio MCP server for delegate, image cache, clean fetch, and blobs |
| `stingyroute clip` | Slim clipboard or stdin text for web chats |

The commands above assume `stingyroute` is on your `PATH` (for example after `npm link`). Otherwise use `node ./bin/stingyroute.js <command>`.

### Add any provider

`stingyroute add` walks through a custom endpoint: dialect (`openai`, native `gemini`, or `anthropic`), base URL, env var name, API key, optional `/models` discovery, free-tier and limit metadata, and which profile waterfalls should include the new id. The key is written only to `.env` (mode `0600` on POSIX). `providers.json` stores `apiKeyEnv`, never the secret. Local Ollama and LM Studio can leave the key blank.

```bash
stingyroute add
stingyroute models groq-free --search llama
stingyroute models https://api.cerebras.ai/v1 --dialect openai --search qwen
```

`stingyroute models` reads a configured provider's key from `.env`, or `API_KEY` when you pass a raw URL. Restart `stingyroute start` after adding a new provider so the running proxy loads it. The dashboard can set or clear a configured provider key on loopback only; it never reads a key back, and `POST /api/keys` is refused while `--tunnel` is active.

The local dashboard **Config** drawer can edit profiles, waterfalls, provider enable/limits, and optimizer settings, then save and hot-reload them without a restart. `GET /api/config` returns only `apiKeyEnv` names and a `hasKey` boolean. `POST /api/config` and `POST /api/keys` are loopback-only and are refused while `--tunnel` is active.

## Models, profiles, and daily budgets

The primary way to use StingyRoute is to send one of these `model` values:

- `auto`: free-first waterfall, then paid fallback
- `free`: hard `$0` lock (`routingMode: "free-only"`, terse output, `$0` daily paid budget)
- a real model name: `claude-opus-5-5`, `deepseek/deepseek-v4-flash`, `gemini-3.5-flash-lite`, `anthropic/claude-opus-5-5`, and other enabled provider slugs

`GET /v1/models` lists `auto`, `free`, enabled providers' real model slugs, any models from the last `stingyroute sync` cache, then the optional preset profile ids. Older `providers.json` files that omit `free` or `modelPrefixes` still get those defaults in memory at startup. `stingyroute sync` also lets an unprefixed OpenRouter name resolve when the cache contains exactly one matching `vendor/name` id.

Each profile has a `routingMode`: `free-first` (default), `free-only`, or `paid-only`. `settings.globalFreeTierMode` can override every profile with `free-only` or `paid-only`; `profile` respects each profile. `X-Stingy-Free-Only: 1` always wins and locks the request to free providers.

Hybrid routing resolves `model` in this order: exact profile name, then a scoped profile from `/p/<profile>/...` or `X-Stingy-Profile`, then passthrough to a configured provider id, exact provider model, `modelPrefixes`, OpenRouter vendor mapping, or a unique synced OpenRouter cache id. Direct enabled providers such as `anthropic-paid`, `openai-paid`, and `gemini-free` win before OpenRouter's mapped fallback. If a free provider prefix matches a model that is not free on that provider, StingyRoute uses a paid provider that can serve the same name when one is enabled. When a scoped profile is already selected, `model: "auto"` (or a missing model) keeps that profile instead of switching to `auto`. Unknown models return HTTP 404 unless `settings.unknownModelBehavior` is `"auto"`. A trailing `[1m]` hint is stripped before matching. Passthrough never swaps the requested slug for a weaker default model. Direct real-model requests use `settings.passthroughCompression` (default `"light"`) and `settings.passthroughOutputStyle` (default `"off"`). Named profiles and `/p/<profile>/` keep that profile's own compression and style.

Optional preset profiles remain available for older configs and clients: `cheap-smart`, `cheap-high`, `browser`, `coding`, `auto-terse`, `cheap-fast`, and `cheap-vision`.

A provider marked `isFree: true` is free only for its configured model, a model listed in optional `freeModels`, or a local/loopback endpoint. An invented `:free` suffix is free only when the provider sets `allowArbitraryFreeSuffix: true`. Free providers also drop client `models`, `route`, `plugins`, `provider`, `transforms`, and `web_search_options` before the request is forwarded. Any other forwarded model is treated as paid: `free-only` and `X-Stingy-Free-Only: 1` block it, daily budgets apply, and a missing `usage.cost` is recorded with `costSource: "estimated_unknown_model"` at a conservative high rate rather than the default model's price. `/p/<profile>/...` is accepted only for `/v1/*` and `/messages`.

```bash
# Profile waterfall
curl http://127.0.0.1:8787/v1/chat/completions -d '{"model":"coding","messages":[{"role":"user","content":"hi"}]}'

# Same coding compression and budget, real Claude slug
curl http://127.0.0.1:8787/p/coding/v1/chat/completions -d '{"model":"claude-opus-5-5","messages":[{"role":"user","content":"hi"}]}'
```

The request `model` may be `auto`, `free`, a real model slug, or an optional preset profile name (`coding`, `cheap-vision`, `browser`, and so on). You can also send:

- `X-Stingy-Profile: coding` to pick a waterfall and daily budget
- `X-Stingy-Agent: browser-agent` to keep per-agent spend separate

`PROXY_API_KEY` is only for authenticating to the proxy. It is never treated as an agent name.

Each profile may set `outputStyle` to `off` (default), `terse`, `caveman`, or `minimal-code`. A non-`off` style appends one fixed line to the static system message before volatile lines are moved, so the prefix stays stable across turns. `auto-terse` uses the same waterfall as `auto` and is there for an A/B comparison. There is no per-request style header.

Daily paid budget is not global. Spend is stored separately per agent and per profile, and a paid provider is skipped only for the request being routed.

A paid provider is skipped when either of these is already at or above that request's profile `dailyBudgetUsd`:

- today's paid spend for this agent, summed across every profile
- today's paid spend for this profile, summed across every agent

The cap used is the requested profile's `dailyBudgetUsd`, not a separate per-agent limit. One agent's spend does not count against a different agent. One profile's spend does not count against a different profile, except that an agent's own total follows that agent when it switches profiles. Example: `browser-agent` spending `$0.25` does not lock `browser-agent` out of `coding` while `coding` allows `$1.00`, and it does not lock a different agent such as `researcher`. The same `$0.25` does block `browser-agent` on a profile whose cap is `$0.25`. When paid providers are skipped for budget and a free provider remains, the request still runs. If nothing remains, the proxy returns HTTP 429 and records a `budget_capped` row without adding spend.

The `browser` profile is a free-first, terse, `$0.25` waterfall for browser agents such as OpenBot, browser-use, Playwright, or Nanobrowser.

## Client setup

Default listen address: `http://127.0.0.1:8787`.

If `PROXY_API_KEY` is set, `/v1/*` requires `Authorization: Bearer <PROXY_API_KEY>` or `x-api-key: <PROXY_API_KEY>`.

### Generic OpenAI clients

```bash
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1
export OPENAI_API_KEY=<PROXY_API_KEY>
```

Use model `auto`, `free`, or a real model name such as `gemini-3.5-flash-lite`.

### OpenBot Desktop and OpenBot Cloud

OpenBot Desktop can call `http://127.0.0.1:8787/v1` directly. No tunnel is required.

OpenBot Cloud blocks private addresses. Run `stingyroute start --tunnel`, then paste the printed `https://*.trycloudflare.com/v1` URL and Bearer key.

### Claude Code

Claude Code needs **both** variables. Without `ANTHROPIC_AUTH_TOKEN` it stays on OAuth login and never talks to StingyRoute.

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787
export ANTHROPIC_AUTH_TOKEN=<PROXY_API_KEY>
export ANTHROPIC_MODEL=auto
```

Set `ANTHROPIC_MODEL` to `auto`, `free`, a real Claude slug such as `claude-opus-5-5`, or an optional preset profile. StingyRoute does not silently alias raw `claude-*` names onto Gemini or another free model. If `anthropic-paid` is enabled, `claude-*` goes there. If only `openrouter-paid` is enabled, StingyRoute maps `claude-opus-5-5` to `anthropic/claude-opus-5-5` on OpenRouter and keeps that request paid, so `X-Stingy-Free-Only: 1` and the `free` profile still block it. An unconfigured `claude-*` request returns HTTP 404 `not_found_error` unless a matching paid provider is enabled, or you explicitly set `settings.unknownModelBehavior` to `"auto"`.

### Cursor / Grok Build

Cursor was renamed Grok Build in late November 2026 (`https://docs.grok.com`). Legacy Cursor builds still exist. Both products send BYOK traffic through their cloud backend and reject `127.0.0.1` / LAN addresses with HTTP 403.

To use StingyRoute from those editors:

1. Be on a paid plan that allows a custom OpenAI base URL
2. Run `stingyroute start --tunnel` (`PROXY_API_KEY` is mandatory)
3. Paste the public tunnel URL and Bearer key

Override OpenAI Base URL currently strips `reasoning_effort`. Use the `cheap-high` profile (`defaultReasoningEffort: "high"`) if you need that flag restored. Tab autocomplete stays on the editor's built-in models. Override settings may reset after updates.

### Cline, OpenCode, Aider

Point the OpenAI-compatible base URL at `http://127.0.0.1:8787/v1`, set the API key to `PROXY_API_KEY`, and choose `auto`, `free`, or a real model name.

### Codex CLI

Codex talks to `POST {base_url}/responses` when `wire_api = "responses"`. StingyRoute accepts that route in stateless mode: send the full `input[]` on every turn. `previous_response_id` and OpenAI-hosted tools such as `web_search`, `web_search_preview`, `file_search`, `code_interpreter`, `computer_use_preview`, and `image_generation` return HTTP 400. Custom tools such as `apply_patch` also return 400. Stay on standard function tools. Codex CLI defaults have not been live-verified against this proxy; if Codex sends hosted or custom tools, disable those tools in the Codex config and keep `wire_api = "responses"` with function tools only. `openai`, `ollama`, and `lmstudio` are reserved built-in provider IDs in Codex, so the custom provider must use another id such as `stingyroute`.

```toml
model = "auto"
model_provider = "stingyroute"

[model_providers.stingyroute]
name = "StingyRoute"
base_url = "http://127.0.0.1:8787/v1"
wire_api = "responses"
env_key = "STINGYROUTE_API_KEY"
```

Set `STINGYROUTE_API_KEY` to the same value as `PROXY_API_KEY` when the proxy requires a key.

## Cache-safe optimization

Each failover attempt clones the original request and optimizes for **that** provider. Aggressive free-tier mutations never leak into a later paid cached attempt.

- `tools[]` are sorted by function name. Object keys inside schemas are sorted. Arrays such as `enum` and `required` stay in caller order. `includeTools` and `excludeTools` stay locked for the session and still keep tools already named in earlier `tool_calls`. `dynamicToolPruning` defaults to `off`. Set it to `free-only` to drop unused tools on free providers only; a missing-tool error retries once with the dynamically pruned tools restored, and that retry does not undo `includeTools` or `excludeTools`.
- Only explicit volatile system lines (`Current time:`, `Current date:`, `Local time:`, `Timestamp:`, `Session ID:`, `Request ID:`) move into a trailing `[Runtime Context]` block. Static dates and UUIDs in policies stay put.
- If the last message is a tool result, volatile lines still leave the system prompt. `safeTrailingRuntimeNote` defaults to true and appends them as a trailing note instead of rewriting an older user turn.
- `historyTruncation: "free-only"` (default) shortens older tool output only for `isFree: true` providers. Paid cached providers keep prior cleaned messages immutable.
- File-read tool results keep code, HTML, JSX, braces, and indentation. They are truncated only after `singleToolMaxChars`, and the full text is archived as a blob. Browser and fetch results can be slimmed. Shell and other tool results only lose ANSI codes, progress-bar overwrites, and repeated log lines. They are not JSON-reserialized or table-packed.
- `compression: "light"` minifies JSON for browser and fetch tool output. Deep DOM attribute stripping and tracking-parameter removal run only when compression is `aggressive`.
- Light and aggressive modes fold runs of 3+ log lines that start with a timestamp or a log level. Source-code braces and indentation stay intact.
- Newer duplicate tool outputs (>= 400 chars) and repeated inline images can be replaced with a hash stub. A stub never removes the only remaining full copy, and matches more than 16 messages back are left alone.
- `explicitCacheControl` providers attach `cache_control` only when the static prefix meets `minCacheTokens` and the prefix is reused or the thread already has 4+ messages. Once enabled, the breakpoint stays sticky for the 10-minute TTL. Implicit-cache providers such as DeepSeek, OpenAI, and Gemini are left unchanged. StingyRoute does not set OpenRouter `provider.sort`.
- Example `minCacheTokens` values in `providers.json.example`: Claude Sonnet `512`, Haiku 4.5 `4096`, OpenAI and Gemini Flash `1024`.
- Optional `longContextThreshold` marks `nearCliff` and applies long-context multipliers. Example thresholds in `providers.json.example`: Haiku 4.5 `100000`, Gemini 3.1 Pro `200000`, OpenAI `272000`, and `null` for Sonnet. Optional `maxRequestCostUsd` skips a paid provider when the **uncached worst-case** input cost exceeds the cap. If nothing cheaper remains, the proxy returns HTTP 429 `max_request_cost_exceeded` and logs `CAPPED`. Do not set that cap too low on large cached threads: the check ignores cache discounts on purpose.
- `visionOffload: "sidecar"` is opt-in per profile and runs only on paid providers. Cache hits reuse a stored description; misses call `visionSidecarProfile` (default `cheap-vision`). Sidecar descriptions are secret-redacted before they are cached or injected. A `paid-only` request skips free vision sidecars unless `allowFreeVisionSidecarOnPaidOnly` is `true`. The older `allowFreeVisionSidecar: true` default does not opt a paid-only request into a free sidecar, including configs written by `init`. `allowFreeVisionSidecar: false` still allows a paid vision sidecar. Send `X-Stingy-Raw-Vision: 1` to keep original pixels. If the sidecar fails and the image is still present, a provider with `supportsVision: false` is skipped instead of receiving the raw image. Client `X-Stingy-Sidecar` headers are ignored.
- `memorySweep` defaults to `free-only`. `milestone` also compact paid threads at `compactAtTokens` (default `80000`). System messages and the last `keepRecentToolMessages` stay untouched. Standing rules are never summarized.
- `stingyroute clean-memory <file>` audits duplicates, stale dates, and oversized blocks. `--dry-run` is the default and overrides `--apply`. `--merge` uses a free tier unless `--allow-paid`. `--apply` writes a `.bak.<timestamp>` backup first. `<!-- immutable -->` blocks and `# Rules` / `## Security` / `SOUL` sections are never modified.

## Tunnel

`--tunnel` shells out to a system `cloudflared` binary. StingyRoute never bundles that binary.

```bash
stingyroute start --tunnel
```

The command refuses to start without `PROXY_API_KEY`. If `cloudflared` is missing it prints:

```text
winget install Cloudflare.cloudflared
brew install cloudflared
sudo apt install cloudflared
```

## Security

StingyRoute is localhost-first. The default bind is `127.0.0.1`. Treat a tunnel or a non-loopback `--host` as exposing a local proxy to a wider network, and require `PROXY_API_KEY` in those cases.

API keys live in a plaintext `.env` file under the OS user account. On POSIX, `init` writes that file with mode `0600`. Protection is the operating system's user ACLs, not an encrypted vault.

Secret redaction on logging free tiers is a regex scrub of obvious key patterns. It is not full DLP. Do not send secrets to a provider marked `mayLogOrTrain: true` and assume they cannot leak.

Hooks, MCP, and clip never proxy OAuth. StingyRoute does not read, store, or forward Claude, Google, OpenAI, Cursor, or Copilot login tokens.

Streaming responses are buffered until the upstream finishes, then sent to the client. The proxy does not forward tokens as they arrive.

Defaults:

- Binds to `127.0.0.1` unless you override `--host`
- When `--tunnel` is off and the bind address is loopback, `Host` must be loopback (`127.0.0.1`, `localhost`, `[::1]`, or `::ffff:127.0.0.1`) or the proxy returns HTTP 403
- A non-loopback `--host` requires `PROXY_API_KEY`
- Browser `Origin` values other than localhost / `127.0.0.1` / `[::1]` get HTTP 403 on all routes
- `--tunnel` requires `PROXY_API_KEY` and protects `/`, `/health`, `/api/balances`, `/v1/*`, and `/messages`
- Request bodies larger than 15 MB return HTTP 413
- API keys and Authorization headers are not written to request logs. `stingyroute start --tunnel` prints the proxy key once so you can paste it into the client.

## Hooks, MCP, and clip

StingyRoute can save tokens for consumer and flat-rate subscriptions without proxying OAuth. Hooks, MCP, and clip never read, store, or forward Claude, Google, OpenAI, Cursor, or Copilot login tokens.

| Surface | What works |
| --- | --- |
| Claude Code | `PostToolUse` output rewrite and `PreToolUse` loop deny |
| Claude Desktop | MCP tools only |
| GitHub Copilot AI Credits | camelCase `modifiedResult` rewrite and loop deny |
| Cursor / Grok Build | MCP output rewrite only; built-in Shell and Read stay observe-only |
| Codex CLI | `PreToolUse` loop deny only; Codex rejects `updatedToolOutput` |
| Antigravity CLI `agy` | `PreToolUse` loop deny only; pair with `stingyroute mcp` |
| Legacy Gemini CLI | `BeforeTool` loop deny only |
| OpenCode | Use the stdio MCP server; do not point OpenCode at a subscription OAuth session |
| Web chats | `stingyroute clip` for Claude.ai, ChatGPT, and Gemini |

`stingyroute hook --target <name> --print-config` and `stingyroute mcp --print-config` print paste-ready snippets. Hook targets are `claude`, `copilot`, `cursor`, `codex`, `antigravity`, and `gemini-cli`. Config still loads from `~/.stingyroute/` unless `--local` is passed. OpenAI single-user `Sign in with ChatGPT` stays on the v2.0 roadmap. Incoming `POST /v1/responses` is available in stateless mode and does not support `previous_response_id` or OpenAI-hosted server tools.

## Comparisons

StingyRoute is a local cost router, not a hosted gateway. LiteLLM and similar proxies can speak more provider dialects and often need a Python environment. OpenRouter already failovers across its own catalog; StingyRoute can still sit in front of OpenRouter and other free keys so a single local URL can spill from Gemini to Vaaya to Groq to OpenRouter. Direct provider SDKs are simpler if you only ever call one paid model.

## Development

```bash
npm test
node ./bin/stingyroute.js start --port 8787
```

`npm test` runs `node --test`. It uses Node's built-in test runner and local mock HTTP upstreams. No network keys are required. Live scripts such as `scripts/live-e2e.js` and `scripts/eval-quality.js` stay in the git repository and out of that suite.

## Website

The static landing page lives in [`docs/`](docs/) in this repository, together with `docs/llms.txt` and `docs/install.txt` for coding agents. It is not included in the npm package.

## Release notes

**v1.0.0** is the first public package version (`package.json` is `1.0.0`). It adds first-class `routingMode` (`free-first`, `free-only`, `paid-only`), a paid A/B quality eval script, and the monochrome coin mark. Earlier internal builds added:

- **Prefix diet:** prefix anatomy is stored as section indexes and token counts, not prompt headings. Aggressive schema diet drops schema metadata and keeps user property names, `$defs`, and `default` values. Uniform JSON arrays from browser or fetch tools can be packed as `_table` / `_rows` when that rewrite is smaller and the JSON has no unsafe integers or `__proto__` keys. Deep `dom` cleanup strips tracking parameters and noisy attributes only in aggressive mode.
- **Hooks, MCP, and clip:** `stingyroute hook`, `stingyroute mcp`, and `stingyroute clip` slim tool output and clipboard text without proxying subscription logins.
- **Vision and memory:** an opt-in vision sidecar image cache, a cache-safe working-memory sweep, and `stingyroute clean-memory` for standing memory files.
- **Paid-model savings:** log-noise stripping, tail-only duplicate stubs, ROI-gated `cache_control`, long-context cliff flags, and an optional uncached `maxRequestCostUsd` pre-flight cap.

Unconditional mid-conversation tool pruning is not included. Optional `dynamicToolPruning: "free-only"` is off by default because changing `tools[]` can bust upstream KV prefix caches.

## License

MIT. See [LICENSE](LICENSE).
