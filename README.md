# StingyRoute

StingyRoute is a standalone, zero-dependency local proxy that sits between your coding agent and LLM providers. It waterfalls free-tier capacity first, keeps prompt prefixes cache-stable, slims bulky tool output, and stops identical tool-call loops before they burn quota.

```bash
npx stingyroute init
npx stingyroute start
```

Requires Node.js 20 or newer. There are no npm dependencies.

## What it does

- OpenAI-compatible `POST /v1/chat/completions` and Anthropic-compatible `POST /v1/messages`
- Profile waterfalls such as `auto`, `cheap-fast`, `cheap-vision`, `cheap-smart`, `cheap-high`, and `coding`
- Free-tier RPM/TPM/RPD/TPD sliding windows, shared `quotaGroup` pools, and `Retry-After` cooldowns
- Cache-safe request cleanup: stable tool order, narrow volatile-line relocation, secret redaction on logging free tiers
- Tier-aware compression: aggressive DOM/JSON slimming on cheap profiles, light JSON minify on coding profiles
- Loop circuit-breaker for repeated identical tool calls
- Live dashboard at `http://127.0.0.1:8787/`: savings, paid spend, tokens, free and cache rates, provider waterfall, and a request feed. `stingyroute stats` prints the same ledger in the terminal.

StingyRoute does **not** invent free quota. Provider limits change by account, region, and date. Treat the numbers in `providers.json.example` as conservative starting points and confirm them in each provider console.

## Quickstart

```bash
git clone <your-repo-url> stingyroute
cd stingyroute
node ./bin/stingyroute.js init
node ./bin/stingyroute.js start
```

`init` writes `~/.stingyroute/.env` (mode 0600 on POSIX) and `~/.stingyroute/providers.json`, enables only the providers whose keys you entered, and prints paste-ready client settings.

Config lookup order:

1. `./providers.json` then `~/.stingyroute/providers.json`
2. `./.env` then `~/.stingyroute/.env`

Copy `providers.json.example` and `.env.example` if you prefer to edit by hand. `.env` is hidden and gitignored, so it will not show up beside `.env.example`. `stingyroute start` prints the env file it loaded. Never commit real keys.

### CLI

| Command | Purpose |
| --- | --- |
| `stingyroute init` | Interactive key wizard and home-directory config |
| `stingyroute start [--port 8787] [--host 127.0.0.1] [--tunnel]` | Run the proxy |
| `stingyroute stats` | ASCII spend, cache, and free-tier summary |
| `stingyroute doctor` | Live 1-token ping of every enabled provider |
| `stingyroute sync` | Refresh the OpenRouter `$0` catalog and warn about dead slugs |

Windows users can double-click `start-stingyroute.bat`.

## Profiles and headers

The request `model` may be a profile name (`auto`, `coding`, `cheap-vision`, …). You can also send:

- `X-Stingy-Profile: coding` to pick a waterfall and daily budget
- `X-Stingy-Agent: pouncer` to keep per-agent spend separate

`PROXY_API_KEY` is only for authenticating to the proxy. It is never treated as an agent name.

When today's paid spend for that agent or profile reaches `dailyBudgetUsd`, paid providers are skipped and `$0` providers stay eligible. If nothing remains, the proxy returns HTTP 429.

## Client setup

Default listen address: `http://127.0.0.1:8787`.

If `PROXY_API_KEY` is set, `/v1/*` requires `Authorization: Bearer <PROXY_API_KEY>` or `x-api-key: <PROXY_API_KEY>`.

### Generic OpenAI clients

```bash
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1
export OPENAI_API_KEY=<PROXY_API_KEY>
```

Use model `auto` or another profile id.

### OpenBot Desktop and OpenBot Cloud

OpenBot Desktop can call `http://127.0.0.1:8787/v1` directly. No tunnel is required.

OpenBot Cloud blocks private addresses. Run `stingyroute start --tunnel`, then paste the printed `https://*.trycloudflare.com/v1` URL and Bearer key.

### Claude Code

Claude Code needs **both** variables. Without `ANTHROPIC_AUTH_TOKEN` it stays on OAuth login and never talks to StingyRoute.

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787
export ANTHROPIC_AUTH_TOKEN=<PROXY_API_KEY>
```

### Cursor / Grok Build

Cursor was renamed Grok Build in late November 2026 (`https://docs.grok.com`). Legacy Cursor builds still exist. Both products send BYOK traffic through their cloud backend and reject `127.0.0.1` / LAN addresses with HTTP 403.

To use StingyRoute from those editors:

1. Be on a paid plan that allows a custom OpenAI base URL
2. Run `stingyroute start --tunnel` (`PROXY_API_KEY` is mandatory)
3. Paste the public tunnel URL and Bearer key

Override OpenAI Base URL currently strips `reasoning_effort`. Use the `cheap-high` profile (`defaultReasoningEffort: "high"`) if you need that flag restored. Tab autocomplete stays on the editor's built-in models. Override settings may reset after updates.

### Cline, OpenCode, Aider

Point the OpenAI-compatible base URL at `http://127.0.0.1:8787/v1`, set the API key to `PROXY_API_KEY`, and choose a profile name as the model.

## Providers and quirks

Edit model ids before relying on them. Catalogs move.

| Provider | Base URL | Notes |
| --- | --- | --- |
| Gemini AI Studio | `https://generativelanguage.googleapis.com/v1beta/openai` or native `.../v1beta` | Free-tier quotas vary by key and region. Native dialect strips `$schema` / `strict` / `additionalProperties` when `stripStrictSchema` is true and preserves `thoughtSignature` on tool calls. |
| Vaaya | `https://vaaya.ai/api/llm/v1` | Not `api.vaaya.ai`. Example free models include `deepseek/deepseek-v4-flash:free`; live catalogs may list newer ids such as `deepseek/deepseek-v4.1-flash:free` or alias `vaaya/free`. Shared free pool, `resetUtcHour: 18.5` (midnight IST), `maxBodyBytes: 524288`, `maxOutputTokens: 8192`. `vaaya-vision-free` uses `quotaGroup: "vaaya-free"`. |
| Groq | `https://api.groq.com/openai/v1` | HTTP 400 if `logprobs`, `logit_bias`, `top_logprobs`, or `messages[].name` are present, or if `n !== 1`. |
| OpenRouter | `https://openrouter.ai/api/v1` | Prefer `openrouter/free` over a stale hardcoded `:free` slug. Sticky routing hashes the first system/developer message and the first non-system message. `explicitCacheControl` attaches `cache_control`. Privacy-sensitive profiles can set `extraBody.provider.zdr = true`. |
| DeepSeek | `https://api.deepseek.com` | Automatic prefix cache; usage may report `prompt_cache_hit_tokens` or `prompt_tokens_details.cached_tokens`. |
| Anthropic | `https://api.anthropic.com` | Upstream dialect uses `x-api-key` and `anthropic-version: 2023-06-01`. |
| Ollama | `http://127.0.0.1:11434/v1` | Disabled example entry for a local model. |

`quotaGroup` lets several models on one free account share a single rolling quota pool.

Free-tier providers marked `mayLogOrTrain: true` get secret redaction when `redactSecretsOnFreeTiers` is enabled. That is a best-effort scrub of obvious key patterns, not a guarantee that a prompt is safe to send to a logging tier. The `coding` profile sets `excludeTrainingFree: true` so those providers are skipped.

## Cache-safe optimization

Each failover attempt clones the original request and optimizes for **that** provider. Aggressive free-tier mutations never leak into a later paid cached attempt.

- `tools[]` are sorted by function name. Object keys inside schemas are sorted. Arrays such as `enum` and `required` stay in caller order. Tools are not pruned mid-conversation.
- Only explicit volatile system lines (`Current time:`, `Current date:`, `Local time:`, `Timestamp:`, `Session ID:`, `Request ID:`) move into a trailing `[Runtime Context]` block. Static dates and UUIDs in policies stay put.
- If the last message is a tool result, StingyRoute does not rewrite an older user turn. Set `safeTrailingRuntimeNote: true` if you want a synthetic trailing note instead.
- `historyTruncation: "free-only"` (default) shortens older tool output only for `isFree: true` providers. Paid cached providers keep prior cleaned messages immutable.
- `compression: "light"` minifies JSON tool output and leaves code indentation alone.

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

## Security defaults

- Binds to `127.0.0.1` unless you override `--host`
- Browser `Origin` values other than localhost / `127.0.0.1` / `[::1]` get HTTP 403
- `--tunnel` requires `PROXY_API_KEY` and protects `/`, `/health`, and `/v1/*`
- Request bodies larger than 15 MB return HTTP 413
- API keys and Authorization headers are not written to logs

## Comparisons

StingyRoute is a local cost router, not a hosted gateway. LiteLLM and similar proxies can speak more provider dialects and often need a Python environment. OpenRouter already failovers across its own catalog; StingyRoute can still sit in front of OpenRouter and other free keys so a single local URL can spill from Gemini to Vaaya to Groq to OpenRouter. Direct provider SDKs are simpler if you only ever call one paid model.

## v1.1 (not in this release)

- Incoming `POST /v1/responses` for OpenAI Codex CLI `wire_api = "responses"`
- Dynamic mid-conversation tool-array pruning, omitted on purpose because mutating top-level `tools[]` busts upstream KV prefix caches

## Development

```bash
npm test
node ./bin/stingyroute.js start --port 8787
```

Tests use Node's built-in test runner and local mock HTTP upstreams. No network keys are required.

## License

MIT. See [LICENSE](LICENSE).
