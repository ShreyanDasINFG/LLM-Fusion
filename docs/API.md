# API and routing

Everything is served by one process. Default port `20128`, default bind `0.0.0.0`.

## Routes

| Route | Auth | What it returns |
| --- | --- | --- |
| `GET /` | see below | the dashboard (static files from `public/`) |
| `POST /v1/chat/completions` | `LLMFUSION_API_TOKEN` when set | an OpenAI-shaped chat completion, or a stream of `data:` chunks when `stream: true` |
| `GET /v1/models` | `LLMFUSION_API_TOKEN` when set | `auto`, plus every model id each entry declares as `provider/model` (a provider with a `models` array contributes one id per model) |
| `GET /health` | none | `{status, version, providers_total, providers_ready, uptime_seconds}` |
| `GET /status` | `LLMFUSION_API_TOKEN` when set | per-provider counters, limits, cooldowns, permanent-vs-trial split |
| `/api/*` | `LLMFUSION_API_TOKEN` when set, from a non-loopback address | the dashboard's own JSON: `overview`, `providers`, `providers/:id`, `keys`, `keys/:id`, `analytics`, `events`, `settings` |

With no `LLMFUSION_API_TOKEN`, anything that can reach the port can read and change settings. Bind `LLMFUSION_HOST=127.0.0.1` when that is not what you want.

## Request

Same body as OpenAI's chat completions. `model` may be:

- `auto` or omitted: the router picks, in priority order.
- `provider/model`, for example `groq/openai/gpt-oss-120b`: only that provider is tried, with that model id, and if it is unavailable the request fails with the skip list rather than falling through to another provider. A prefix that matches no provider is treated as `auto`.
- A bare provider id such as `groq` is not a pin. It is sent through as a model name and routed like `auto`; use `groq/<model>` to pin.

Anything else in the body (`temperature`, `max_tokens`, `tools`, `stream`, and so on) is passed to the provider untouched.

## Routing

Providers are tried in `priority` order, lowest first. A provider is **skipped** and never called when it:

- has no key (and is not keyless),
- is disabled,
- is cooling down after a failure,
- has hit its daily or per-minute request cap,
- has hit its monthly token cap,
- is a `trial` whose `credit_valid_days` window has expired.

A refusal, rate limit, timeout, server error or network failure puts that provider on cooldown (`LLMFUSION_COOLDOWN_SECONDS`, default 60) and the request moves to the next one.

When every provider is skipped and the reason is only cooling down, the request waits for the shortest remaining cooldown, up to `LLMFUSION_WAIT_FOR_FREE_SECONDS` (default 60), then tries again. When it still cannot be served, the reply is `502` with both lists.

## Response headers

| Header | Meaning |
| --- | --- |
| `x-llm-fusion-provider` | who actually answered |
| `x-llm-fusion-attempts` | count of real upstream calls |
| `x-llm-fusion-skipped` | count of providers passed over |
| `x-llm-fusion-cache` | `hit` or `miss` (identical requests within `LLMFUSION_CACHE_TTL_SECONDS`) |
| `x-llm-fusion-model` | the model id the provider was asked for |
| `x-llm-fusion-trail` | the attempt path, in order, such as `freeai:429,flm:ok` - which pools were tried and what each one said |

## What counts as a failure

A provider that refuses, times out, cannot be reached, returns a 5xx, or answers 200 with an empty message is a failure, and the next pool is tried. An empty 200 is the one that used to slip through: a reasoning model that spends its whole budget thinking returns a well-formed response with no text in it, which looks like success to a client. Responses that carry `tool_calls` are not empty, so tool use is unaffected.

Streaming gets the same treatment up to a point. The router reads the first chunk before it hands the stream to the caller, so a provider that answers 200 and then sends an error frame, or closes without sending anything, is a failure like any other and the next pool is tried. Once a real chunk is in hand the answer is already on its way, so a break after that cannot be retried: the stream ends with a `data: {"error":{"type":"upstream_stream_error"}}` event rather than stopping silently.

## Failure body

A `502` carries `{error: {message: "no provider answered", type: "upstream_unavailable"}, attempted: [...], skipped: [...]}`. Each skipped entry names the provider id and the reason: `disabled`, `no-key`, `trial-expired`, `daily-cap`, `minute-cap`, `monthly-token-cap` or `cooldown`, usually with a detail such as `37s left` or `12/50`. Each attempted entry names the provider, whether it succeeded, how long it took, and the upstream error when it did not.

## Caching

Identical chat requests (same body, same resolved model) are answered from an in-memory cache for `LLMFUSION_CACHE_TTL_SECONDS`, default 300. The cache is keyed on the request body, so a different `temperature` or `max_tokens` is a different request. Streaming requests are not cached. `x-llm-fusion-cache: hit` marks a cached reply.

## Quota bookkeeping

Counters are kept per provider per day in `state/quota.json` (`LLMFUSION_STATE_PATH`), and survive restarts. Usage is counted from what the provider reports in `usage`; a provider that omits it is counted for requests only. The `free` block of each `providers.json` entry supplies the caps; `null` means no published cap, which is not the same as unlimited but is treated as no local limit.
