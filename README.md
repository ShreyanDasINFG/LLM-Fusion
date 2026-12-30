# LLM-Fusion

Free, keyless LLM router: one OpenAI-compatible endpoint in front of 74 AI providers, 16 of which need no API key, no account and no card.

![The Providers view: routing order, live state, requests today, and why each provider is skipped](docs/providers.png)

Free, no API key, no account, OpenAI-compatible, self-hosted, automatic failover, quota tracking, image input, tool calling, Node 20.10+ with no runtime dependencies, MIT licensed.

Point any OpenAI client at it: each request goes to the first provider that still has room, a provider that refuses is skipped until its cooldown ends, and a dashboard on the same port shows who answered, what it cost in quota, and why the others were passed over. The other 58 entries are free tiers and one-time credits you add your own key to, kept apart from the keyless routes, plus the local runtimes on your own machine.

![The dashboard: providers ready, requests and tokens today, cache hits, and the keyless notice](docs/dashboard.png)

## What works, and what does not

Checked on 31 December 2026 at 00:37 IST with `node scripts/verify-providers.mjs --keyless`, which sends one real chat request to every route with no `Authorization` header and counts only a real completion.

**11 of the 16 keyless routes answered:** AI Horde, APIsFreeLLM, BlockRun, flm, Free.ai, JarvisClaw, Kilo, murakumo, Omni Hub, Pollinations, TensorNet.

**The other five did not, at that moment.** None of them is broken permanently; all five have answered on other days.

| Route | What it returned | What it means |
| --- | --- | --- |
| GrexLabs | 403, a Cloudflare challenge | Intermittent. It answered earlier the same day and then refused again. 100 requests/day when it lets you through. |
| LLM7 | 429 | The shared anonymous bucket is empty. About one small reply a minute at best. |
| OVHcloud | 200 with empty content | Its anonymous lane flaps. The same model answers a minute later, or 429s on its own 2/minute bucket. |
| Vireonix | 502 | The relay's upstream was down at that moment. 20M input tokens/hour when it is up. |
| VLM Run | 403 | Refuses this IP right now. Its free ids are OCR and document models, not general chat. |

**Flaky by nature rather than broken:** Kilo's two Nvidia vision ids (503 from Nvidia's content-safety service, or a timeout), BlockRun's free pool (capacity exhausted for minutes at a time), GrexLabs (Cloudflare), and Free.ai (6,000 tokens a day, which is about three 1920x1080 screenshots).

**The other 58 entries need a key.** Four of those are local runtimes (Ollama, LM Studio, llama.cpp, vLLM), which need no key but do need a model installed on the machine. The remaining 54 are free tiers you sign up for, one free key each, no card; the table below says what each one gives you. Nothing in this catalogue costs money, and no route here has ever been charged for.

## Start

Needs Node 20.10 or newer. Nothing else: no database, no native modules, two dev dependencies.

```bash
git clone https://github.com/ShreyanDasINFG/LLM-Fusion && cd LLM-Fusion
npm install && npm run serve
```

`npm run serve` builds and starts the server. Open <http://localhost:20128/> for the dashboard, then send it a request:

```bash
curl -s http://localhost:20128/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"messages":[{"role":"user","content":"say hello"}]}'
```

From a phone on the same network, use `http://<machine-ip>:20128/`. The dashboard is built for that too: below 700 px every table turns into stacked cards, so nothing is clipped and nothing needs sideways scrolling.

## What it needs

- **Node 20.10+.** The server checks at startup and prints what it found if the version is too old.
- **Nothing else to try it.** With no keys and no local model it still answers through the anonymous gateways (Free.ai, Kilo, AI Horde, BlockRun, Pollinations, Omni Hub, TensorNet), 88 verified free model ids between them, and through any local runtime it finds on this machine.
- **A free key to make it useful all day.** Every key below is free and needs no card.

## The honest no-key limit

Sixteen routes answer with no account, no key and no card. Ordered by how much they can actually take, measured 2026-12-26:

| Route | Anonymous allowance | Notes |
| --- | --- | --- |
| flm | 60 requests/min, 20,000/day, 10M tokens/day | one `auto` model, community-run, treat prompts as public |
| APIsFreeLLM | 10,000 requests/day or 10M tokens/day | one hosted 35B model, 1 request/s |
| Vireonix | 20M input tokens/hour per IP | `auto` only, a relay |
| Free.ai | about 6,000 tokens/day | 14 chat ids, and the tokens go fast |
| Kilo Gateway | 200 requests/hour | the free `:free` model ids |
| BlockRun | 10/min, 100/hour | 7 free ids out of 126 |
| GrexLabs | 100/day per IP | 4 free ids verified out of about 30 |
| VLM Run | 100/day per IP | one small chat model; the rest of its 34 ids need a key |
| TensorNet | 6/min, 2 at once | one 14B model on a donated fleet; slow until the machine is warm |
| murakumo | no published cap | one 35B model, 16K context, community nodes can read prompts |
| Omni Hub | none published, 8 in a row answered | relays fifteen free clusters; answers as a small llama whatever id you send |
| JarvisClaw | no number published, 9 in a row answered | `auto/free` only; every other id wants USDC |
| AI Horde | volunteer queue | needs `max_tokens` of at least 16 |
| Pollinations | one reply per 45 s, 100/day | best effort, cached by URL |
| LLM7 | about one small reply a minute | the shared bucket empties fast |

OVHcloud AI Endpoints was switched off earlier on 2026-12-26 after days of 429s and switched back on that night: at 23:54 IST every model tried answered with no key, while `gpt-oss-120b` and `Llama-3.3-70B` returned 429 on their own buckets in the same minute. Its limit is the clearest example of per-model buckets: 2 requests/min per IP *and per model*, so each free id gets its own 2/min rather than 2/min in total. Expect the lane to close again.

Thirteen of those model ids can read an image, across four routes, and only those are ever sent one: `npm run verify:keyless` alone does not prove vision, so each was handed a PNG of digits and asked for the digits. Qwen2.5-VL-72B and qwen3-vl-30b-a3b on OVHcloud, five on Free.ai (qwen-vl, qwen25-vl, and the auto, auto-coding and auto-reasoning aliases, all of which turned out to sit in front of the same vision backend), five on VLM Run (qwen3.5-0.8b, paddleocr-vl, granite-docling, lightonocr and pp-ocrv6, the last of which answers OCR JSON), and `particle-ai/particle-1:free` on Kilo, which reads an image and returns tool calls in the same request, so it is the one keyless id here that can drive a desktop agent. A request carrying an image skips every provider that has not passed that test, and on an entry whose default model is text it uses the entry's vision model instead.

Two things soften the wait. Identical requests are answered from a five minute cache, and a request that finds every provider cooling waits for the shortest cooldown instead of failing. That is enough to work with the thing before you ever make an account. One free key from the table below still beats it by a wide margin.

Measured on 2026-12-26 at 23:56 IST with the four new routes in the pool, because a catalogue size says nothing about throughput. One question at a time, the way a phone user actually asks: 10 of 10 answered, 0.8 s to 4.7 s each, every one of them from flm. A burst of 30 at once: 30 of 30 answered, spread over ten pools, p50 0.8 s and p95 8.4 s, with Omni Hub taking five, murakumo three and TensorNet two. Once the allowances are gone the same burst is refused within the request budget instead of hanging. The free routes together are worth a few requests a minute, not fifty a second; the router's job is to spend what exists in the right order and fail honestly when it is gone.

What you give up on those routes: anonymity is not privacy. Kilo's own docs say its free routes may go to providers that log prompts, and AI Horde asks you to treat every request as public because volunteers run the workers. Vireonix and GrexLabs are relays that name their upstream in the response, Omni Hub relays fifteen free clusters at once, JarvisClaw is a pay-per-call marketplace whose free lane is shared with everyone else, murakumo can serve its free lane on community-run nodes, flm is one community server, APIsFreeLLM says it keeps a technical record of every call, and Pollinations is best effort with no promises. Do not send anything private through a route that needs no account.

## Free keys, what each one gets

| Provider | What a free key gets | Where to get it |
| --- | --- | --- |
| Google AI Studio (Gemini) | 250 requests/day, 10/minute, `gemini-2.5-flash` | <https://aistudio.google.com/apikey> |
| Groq | 1,000 requests/day ceiling on a fast `gpt-oss-120b` | <https://console.groq.com/keys> |
| OpenRouter (`:free` models only) | 50 requests/day without a top-up | <https://openrouter.ai/keys> |
| GitHub Models | 50 requests/day with a GitHub account | <https://github.com/settings/tokens> (`models:read`) |
| LLM7 | Instant signup, no published daily cap, ~80 models | <https://dash.llm7.io/#/api-keys> |
| NVIDIA NIM | Free developer tier, ~40 requests/minute | <https://build.nvidia.com> |
| Z.AI GLM Flash | Flash models free, no published cap | <https://z.ai> |
| Cloudflare Workers AI | 10,000 Neurons/day (needs your account id in the base URL) | <https://dash.cloudflare.com/profile/api-tokens> |
| Cerebras | One-time $5 credit, valid 30 days (marked `trial`, not a free tier) | <https://cloud.cerebras.ai> |

Paste a key into the **Keys** view and it becomes the first route. Keys are sealed into `keys.enc` with AES-256-GCM when `LLMFUSION_MASTER_KEY` is set, or read from `LLMFUSION_KEY_<PROVIDER>` environment variables, and are never logged.

## Local models count too

Ollama, LM Studio, llama.cpp (`llama-server`) and vLLM are catalogue entries. At startup, and whenever you press **Check local runtimes**, each is asked what it is serving, and a runtime that answers is switched on with the model id it reported. The Edit button on a local row changes its base URL and model, so a server on another port or another machine works without touching the catalogue. Verified against a real llama.cpp server: pointed at it from the dashboard, then served requests through it.

## The dashboard

![Providers view: routing order, live state, and why each provider is skipped](docs/providers.png)

On a phone the same views stack into cards, one field per line, so a provider is still readable and every button is still in reach:

| Phone: overview | Phone: providers |
| --- | --- |
| ![The overview on a 412 px phone screen](docs/dashboard-phone.png) | ![Provider cards on a phone](docs/providers-phone.png) |

Six views, plain HTML/CSS/JS served by the same process, no build step and no framework: **Overview** (readiness, today's requests and tokens, 14-day chart, temporary credits kept separate), **Providers** (routing order with up/down, enable/disable, tier, live state, counters, last error), **Keys**, **Usage** (daily totals and today per provider), **Monitoring** (buffer, failures, latency, recent attempts), **Settings** (timeout and cooldown, applied without a restart).

There are no interactive terminal menus. The process only serves. The dashboard and `/api/` are open on loopback; from another machine they need `Authorization: Bearer <LLMFUSION_API_TOKEN>` when that variable is set, so set it, or bind `LLMFUSION_HOST=127.0.0.1`, before exposing the port.

## The API in one table

| Route | What it does |
| --- | --- |
| `POST /v1/chat/completions` | The one endpoint. OpenAI request shape; streaming supported. |
| `GET /v1/models` | `auto`, plus every `provider/model` you can pin by name, every model each provider declares. |
| `GET /health` | Liveness, version, providers usable right now. |
| `GET /status` | Per-provider counters, limits, cooldowns, permanent-vs-trial split. |

Response headers say what happened: `x-llm-fusion-provider` (who answered), `x-llm-fusion-attempts` (real upstream calls), `x-llm-fusion-skipped` (providers passed over and why), `x-llm-fusion-cache` (`hit` or `miss`). Full routing rules and error shapes: [docs/API.md](docs/API.md).

## How a request is routed

Each request goes to the highest-priority pool that is not already busy: a pool with a request in flight steps aside so one slow answer cannot queue everything behind it, and a pool at its per-minute limit is skipped before it is ever called. A pool that refuses rests, and the rest doubles each time it fails again, up to `LLMFUSION_MAX_COOLDOWN_SECONDS`. When a pool says how long to wait (a `Retry-After` header, or "retry after 39s" in its error), that wait wins if it is longer. One request never spends more than `LLMFUSION_REQUEST_BUDGET_MS` failing over, so a caller gets an honest 502 instead of a two minute hang.

Two other orders were measured on the same 50-request burst and dropped. Even rotation across every ready pool scored 36%, because it handed bursts to pools whose own limits are three a minute and one per 45 seconds, which then refused everything for the next minute. Ranking by free headroom scored better but sent every request to a pool with no per-minute limit, including a relay that was never meant to be first. Priority-first, with busy pools stepping aside, is what ships: 100% on the burst across nine pools, and a question asked one at a time lands on the preferred pool in about a second.

## What this does not do

- **No tool-calling or vision translation.** Those fields pass through untouched to a provider that supports them; nothing is converted.
- **No retry once a stream has delivered a token.** A stream that fails before its first chunk does fail over, and one that breaks later ends with an explicit error event, but the rest of a broken answer cannot be fetched from another pool.
- **No provider adapters beyond OpenAI-compatible HTTP.** A provider that needs a different auth header or a non-OpenAI body would need one written.
- **No tokenizer.** Usage is counted from what the provider reports, so a provider that omits `usage` shows requests only.
- **No per-user accounts.** One optional shared token, nothing more.
- **The attempt log lives in memory** and resets when the process restarts. Quota counters persist in `state/`.
- **Not a hosted service.** It is a single Node process you run, sized for one person and a phone.

## Configuration and tests

Everything has a default; `cp .env.example .env` only if you want to change something. Every variable is documented in [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

```bash
npm test          # builds, then 43 tests on Node's built-in runner
npm run loadtest  # 50 requests through a running server: success rate, fallbacks, where failures came from
npm run bench     # the same five pools simulated, so a router change can be compared before and after
npm run bench:limits  # the per-model bucket and the stream failover, old build against new
npm run verify    # re-probes every provider endpoint and rewrites providers.json dates
npm run verify:keyless  # re-probes just the no-key routes with a real completion, and records what each one answered
npm run seal      # seal keys.plain.json into keys.enc
npm run bump -- 0.5.0   # keeps package.json, package-lock.json and src/index.ts in step
```

MIT licensed. See [LICENSE](LICENSE).
