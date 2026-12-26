# Configuration

Every setting has a default, so nothing here is required to run. To change one, `cp .env.example .env` and edit it; `npm start` reads `.env` from the project root. Real environment variables win over the file.

## Server

| Variable | Default | Meaning |
| --- | --- | --- |
| `LLMFUSION_PORT` | `20128` | listen port |
| `LLMFUSION_HOST` | `0.0.0.0` | listen address. `127.0.0.1` keeps it on this machine |
| `LLMFUSION_API_TOKEN` | unset | when set, `/v1/*`, `/status` and `/api/*` from a non-loopback address need `Authorization: Bearer <token>` |
| `LLMFUSION_STATE_PATH` | `state/quota.json` | where quota counters and dashboard settings persist |
| `LLMFUSION_TIMEOUT_MS` | `45000` | per-attempt upstream timeout |
| `LLMFUSION_COOLDOWN_SECONDS` | `60` | how long a provider rests after a failure; doubles with each failure in a row |
| `LLMFUSION_MAX_COOLDOWN_SECONDS` | `900` | ceiling for that backoff, so a dead pool cannot be rested forever |
| `LLMFUSION_REQUEST_BUDGET_MS` | `30000` | how long one request may spend failing over before it gives up and answers 502 |
| `LLMFUSION_CACHE_TTL_SECONDS` | `300` | how long an identical request is answered from cache |
| `LLMFUSION_WAIT_FOR_FREE_SECONDS` | `60` | how long a request may wait for a cooling provider instead of failing |
| `LLMFUSION_LOG_LEVEL` | `info` | `debug` adds per-request detail |
| `LLMFUSION_CATALOGUE` | `providers.json` | path to the provider catalogue |
| `LLMFUSION_KEYS_FILE` | `keys.enc` | path to the sealed key store |

`LLMFUSION_PORT` is the one a newcomer usually needs: if `20128` is taken, the server says so and prints the exact command for another port.

## Keys

Two ways, and neither one writes a key to a log:

**Environment** (simplest): `LLMFUSION_KEY_<PROVIDER_ID_UPPER>`, for example `LLMFUSION_KEY_GEMINI`, `LLMFUSION_KEY_GROQ`, `LLMFUSION_KEY_OPENROUTER`, `LLMFUSION_KEY_NVIDIA`, `LLMFUSION_KEY_ZAI`, `LLMFUSION_KEY_CEREBRAS`, `LLMFUSION_KEY_CLOUDFLARE`. Put them in `.env`, which is gitignored. With these set the dashboard's Keys view is read-only, because the environment is the source.

**Sealed file** (better if you want to add keys from the dashboard):

```bash
echo '{"gemini":"AIza...","groq":"gsk_..."}' > keys.plain.json
LLMFUSION_MASTER_KEY='a passphrase of 12+ characters' npm run seal
rm keys.plain.json
```

`keys.enc` is AES-256-GCM with a key derived by scrypt, written with mode 600, and gitignored. The server decrypts it at startup when `LLMFUSION_MASTER_KEY` is set. Without that variable the Keys view is locked and says so; providers that got a key from the environment keep working.

## Catalogue

`providers.json` holds 70 entries:

- **41 recurring free tiers** (`tier: "permanent"`): 54 remote providers that need a free key between them, 16 anonymous gateways that need no account at all (flm, APIsFreeLLM, Vireonix, Free.ai, Kilo, BlockRun, GrexLabs, VLM Run, AI Horde, Pollinations, LLM7, OVHcloud, TensorNet, Omni Hub, murakumo, JarvisClaw), and the 4 local runtimes.
- **33 one-time credits** (`tier: "trial"`), each with `credits_usd` and `credit_valid_days`. A trial's window starts on its first successful use, and it stops routing when the window runs out. A trial is never counted as a free tier.
- **4 local runtimes** (`kind: "local"`, `keyless: true`): Ollama, LM Studio, llama.cpp and vLLM. These are part of the 37, not extra.

Fields that matter: `id`, `label`, `base_url`, `model` (the default), `models` (every model id the entry can serve; `/v1/models` lists each one and any of them can be pinned as `provider/model`), `tier`, `priority` (lowest is tried first), `enabled`, `keyless`, `cooldown_seconds`, `timeout_ms`, `max_concurrent` (how many requests the provider will take at once, when its docs say), and a `free` block with `requests_per_day`, `requests_per_minute`, `tokens_per_month`, `credits_usd`, `credit_valid_days`. `null` means no published cap.

Every remote endpoint was probed on 2026-12-26, and each entry records the result in `last_check` with the date in `verified_at`. A 404 or 400 on a probe is not a failure; it is the provider answering without a key. A dead host gets removed rather than kept. Re-check with:

```bash
npm run verify            # every remote endpoint, one-token ping
npm run verify:keyless    # only the no-key routes, with a real completion
```

`verify:keyless` is the one that keeps the no-key table honest: it counts an empty reply as a failure and records what each route actually answered. Its first run found 8 of 11 routes answering, with Free.ai, BlockRun and LLM7 at 429 - spent, busy, and one-a-minute, exactly as their notes say.

Edit the file by hand or from the dashboard, but keep `id` values stable: quota state is keyed on them.

## Local runtimes

Ollama, LM Studio, llama.cpp and vLLM are detected, not configured. At startup and on **Check local runtimes**, each is asked what it serves (`/api/tags` for Ollama, `/v1/models` for the rest); an answer switches it on with the model id it reported. An explicit Disable in the dashboard beats detection. **Edit** on a local row changes its base URL and model, which is how you point at a runtime on another port or another machine.

## Dashboard settings

Timeout and cooldown can also be changed in the Settings view; those changes apply immediately, without a restart, and are stored in the state file. Everything else is read at startup from the environment or `.env`.
