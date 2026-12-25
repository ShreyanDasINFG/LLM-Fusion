# LLM-Fusion

One OpenAI-compatible endpoint in front of the free tiers of several AI providers, with a
dashboard served by the same process. It starts, serves the API and the dashboard, routes,
falls back, and keeps score of what each provider has left. There is no separate build step
and no interactive terminal menu.

## What it does

- `GET /` - the dashboard. Served by the same process from `public/`, plain HTML/CSS/JS, no build step and no framework. Six views: overview, providers, keys, usage, monitoring, settings. Everything is managed there: enable and reorder providers, store keys, watch quotas, read the request log, change defaults.
- `POST /v1/chat/completions` - the one endpoint. Same request shape as OpenAI, so any client that speaks that API can point at it.
- `GET /v1/models` - `auto`, plus every `provider/model` you can pin by name.
- `GET /health` - liveness plus how many providers are usable right now.
- `GET /status` - per-provider counters, limits, cooldowns, and the permanent-vs-trial split.

Routing: providers are tried in `priority` order (lowest first). Providers that cannot be used
(no key, disabled, cooling down, capped, expired credit) are reported as skipped and are never
called; `x-llm-fusion-attempts` counts real upstream calls and `x-llm-fusion-skipped` counts the
ones that were passed over, so a 502 body shows both lists. A provider is skipped when it
has no key, is disabled, is cooling down after a failure, has hit its daily or per-minute
request cap, has hit its monthly token cap, or is a trial whose credit window has expired.
A refusal, rate limit, timeout, server error or network failure puts that provider on cooldown
and the request moves to the next one. `x-llm-fusion-provider` on the response says who answered.

## Dashboard

Open `http://localhost:20128/` after starting the server (or `http://<phone-ip>:20128/` from another device on the same network).

| View | What it does |
| --- | --- |
| Overview | readiness, requests and tokens today, 14-day chart, a separate strip for temporary credits |
| Providers | routing order with up/down, enable/disable, tier badge, live state, counters, last error |
| Keys | which providers have a key, paste a key to seal it into `keys.enc`, remove one |
| Usage | daily totals for 7/14/30 days and today per provider |
| Monitoring | attempts in the buffer, failures, last hour, and the recent attempt log |
| Settings | upstream timeout and cooldown, applied without a restart, plus the runtime facts |

The dashboard's own API is under `/api/` (`overview`, `providers`, `keys`, `analytics`, `events`, `settings`). There are no interactive terminal menus; the process only serves.

**Who may reach it.** The dashboard and `/api/` are open on loopback. From another machine they need `Authorization: Bearer <LLMFUSION_API_TOKEN>` when that variable is set; with no token set, anyone who can reach the port can see and change settings, so bind `LLMFUSION_HOST=127.0.0.1` when it should stay on the machine.

## Install and run

```bash
git clone <repo> && cd LLM-Fusion
npm install
npm run build
npm start
```

Then, from another shell:

```bash
curl -s localhost:20128/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"messages":[{"role":"user","content":"say hello"}]}'
```

There is no build step beyond `tsc` and no runtime dependency: `package.json` has two dev
dependencies (TypeScript and the Node types) and nothing else, so `npm install` cannot fail
on a native module.

## Keys

Free tier keys are yours; the server never invents them and never logs them.

- **Environment**: `LLMFUSION_KEY_GEMINI`, `LLMFUSION_KEY_GROQ`, `LLMFUSION_KEY_OPENROUTER`,
  `LLMFUSION_KEY_NVIDIA`, `LLMFUSION_KEY_ZAI`, `LLMFUSION_KEY_CEREBRAS`. Or put them in `.env`
  (gitignored) - `npm start` reads it.
- **Encrypted file** (optional): put `{"gemini":"...","groq":"..."}` in `keys.plain.json`, set
  `LLMFUSION_MASTER_KEY` to a passphrase of 12+ characters, run `npm run seal`, then delete the
  plaintext file. `keys.enc` is AES-256-GCM with a scrypt-derived key, mode 600, and is gitignored.
  The server decrypts it at startup when `LLMFUSION_MASTER_KEY` is set.

`providers.json` carries 43 entries: 23 recurring free tiers, 20 one-time credits, and 4 local
runtimes. Every remote endpoint was probed on 2026-12-25 and 39 of 39 answered (401, 403, 400,
404 or 200 - anything but a dead host); each entry records that result in `verification`. Re-check
them any time with `npm run verify`, which re-probes every endpoint and rewrites the dates.

A `404` or `400` on a probe is not a failure: it is the provider answering without a key. A `0`
would mean the host is gone, and those entries get removed rather than kept.

Providers marked `keyless` (Pollinations, local runtimes) work with no account at all.
`providers.json` also marks every entry `permanent` or `trial`, so a one-time credit is never
mistaken for a recurring free tier; a trial stops routing once its `credit_valid_days` run out.

## Local runtimes

Ollama, LM Studio, llama.cpp (llama-server) and vLLM are catalogue entries with `kind: local`.
At startup, and whenever you press Check local runtimes in the dashboard, each one is asked what
it is serving (/api/tags for Ollama, /v1/models for the rest). A runtime that answers is switched
on and its model id is taken from what it reported; one that does not answer stays off. An
explicit Disable in the dashboard beats detection. The Edit button on a local row changes its base
URL and model, which is how you point it at a server on another port or another machine.

Verified against a real llama.cpp server (llama-cpp-python, stories260K.gguf, port 8099), pointed
at from the dashboard's Edit path, then a chat request through the endpoint was served by it.
Ollama's protocol was verified the same way against a local server speaking its API.

## Making it work without signing up

The only route that needs no account at all is Pollinations, and its anonymous tier allows about
one reply every 45 seconds. Two things make that less painful: identical requests are answered
from a short-lived cache, and a request that finds every provider cooling waits for the shortest
cooldown (up to LLMFUSION_WAIT_FOR_FREE_SECONDS) instead of failing. When no provider has a key,
the dashboard says so and links the free keys that need no card: Google AI Studio, Groq, LLM7 and
GitHub Models (his GitHub account already exists).

## Configuration

Copy `.env.example` to `.env`. Everything has a default:

| Variable | Default | Meaning |
| --- | --- | --- |
| `LLMFUSION_PORT` | `20128` | listen port |
| `LLMFUSION_HOST` | `0.0.0.0` | listen address (`127.0.0.1` to keep it local) |
| `LLMFUSION_API_TOKEN` | unset | when set, `/v1/*` and `/status` require `Authorization: Bearer <token>` |
| `LLMFUSION_STATE_PATH` | `state/quota.json` | where counters persist across restarts |
| `LLMFUSION_TIMEOUT_MS` | `45000` | per-attempt upstream timeout |
| `LLMFUSION_MASTER_KEY` | unset | passphrase for `keys.enc` |
| `LLMFUSION_CACHE_TTL_SECONDS` | `300` | how long an identical request is answered from cache |
| `LLMFUSION_WAIT_FOR_FREE_SECONDS` | `60` | how long a request may wait for a cooling free tier |

## Tests

```bash
npm test
```

`npm test` builds and then runs the suite on Node's built-in test runner (no test framework
dependency): key sealing, quota caps and trial expiry, routing and fallback, and the HTTP surface.

## What is real and what is stubbed

Real: the HTTP surface, routing order and fallback, cooldown and cap enforcement, the
permanent/trial split, encrypted key storage, JSON-line logs with keys redacted, and the
provider catalogue for seven free tiers plus local Ollama.

Stubbed or not built yet: no per-provider quirk handling beyond OpenAI-compatible HTTP (a
provider that needs a different auth header or a non-OpenAI body needs an adapter); usage is
counted from what the provider reports in `usage`, not from a tokenizer, so a provider that
omits `usage` shows requests only; no tool-calling or vision translation (those fields pass
through untouched); the attempt log lives in memory and resets with the process; no request
auth beyond the optional single token; no per-user accounts.
