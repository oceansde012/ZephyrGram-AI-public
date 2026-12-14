# Decisions

Short ADR-style log. Dates are year-month. Newest last.

## 2026-11 Upstream key pool with cooldown classes
- **Decision:** one provider, several keys (`UPSTREAM_API_KEY`, `UPSTREAM_API_KEYS`, numbered `_2.._9`). Failures are classified (quota, rate_limit, auth, forbidden/model_denied, timeout/network, server/empty_stream, model_missing, client_error) and each class has its own cooldown. All keys are tried for a model before the next model. State is mirrored best-effort into Neon (fingerprints only, never keys).
- **Why:** a single exhausted or throttled key must not break the autoresponder; different failures need different handling (a daily quota is not a per-minute rate limit; a 403 "no access to model" must not bench the whole key).
- **Rejected:** simple round-robin (ignores failure type); relying on one key; a second Render service as failover (tokens work only on services sharing `DATABASE_URL` and `TOKEN_PEPPER`, and the app has one server URL); making DB state authoritative (a sleeping Neon would delay requests, so in-memory state decides and DB writes are async with a circuit breaker).

## 2026-11 Short upstream budgets (50 s total, 30 s first attempt)
- **Decision:** `UPSTREAM_TIMEOUT_MS=50000`, `UPSTREAM_ATTEMPT_TIMEOUT_MS=30000`; all-timeout answer is `500 upstream_timeout`, not 502/503/504.
- **Why:** the Android client retries 502/503/504 up to three times with a 60 s read timeout, so one slow gateway turned a request into minutes of waiting.
- **Rejected:** keeping the old longer budget; returning 504 for timeouts.

## 2026-11 Virtual model `best-of`
- **Decision:** `model: "best-of"` queries up to 3 models of different families in parallel, applies deterministic filters, and lets a judge model pick (heuristic fallback; never an error when any candidate answered). Diagnostics via headers and a text-free `best_of` field.
- **Why:** single models regularly break the plugin's rules (leaks, CJK, truncation, wrong length); a cheap filter plus judge removes the worst replies at about 2.3-3.4x tokens and 5-8 s latency.
- **Rejected:** always one model with fallbacks only (no quality gain); letting the judge see raw candidates as instructions (they are passed as JSON data and injection attempts are rejected); cutting over-long replies server-side (limits are only counted, a reply is never truncated); streaming best-of (`stream: true` bypasses it).
- **Follow-up:** judge now sees a digest of the client's system prompt and its explicit rules, so prompt adherence ranks first; judge failure does not cool its key or model.

## 2026-11 Direct multi-upstream (`EXTRA_UPSTREAMS`) instead of OmniRoute
- **Decision:** extra providers are configured as JSON `{name, base_url, models}` with keys in `EXTRA_KEY_<NAME>`; the proxy talks to each provider directly. Fallback chains and best-of can mix providers.
- **Why:** OmniRoute needs about 1 GB of heap, which does not fit Render's free 512 MB, and it would route chat text through one more third party. Direct calls keep the key pool, cooldown and redaction logic in one place.
- **Rejected:** OmniRoute as a gateway in front of all providers; self-hosting a gateway on the free plan; a separate proxy service per provider.

## 2026-11 Extra provider models are served only by that provider's keys
- **Decision:** a model alias listed under a provider in `EXTRA_UPSTREAMS` is never sent to the primary upstream or to another provider's keys; aliases may be renamed to the provider's real id. A model listed twice fails at startup.
- **Why:** sending a provider's model to the wrong key would burn that key's error budget and could leak a prompt to an unintended provider.
- **Rejected:** trying every key for every model.

## 2026-11 STT and embeddings stay on the primary upstream
- **Decision:** `/v1/audio/transcriptions` and `POST /embeddings` use `UPSTREAM_BASE_URL` and its key pool (STT may be redirected with `STT_BASE_URL` / `STT_API_KEY`); extra providers serve chat models only.
- **Why:** the extra providers are free or small tiers chosen for chat, with unverified audio/embedding endpoints and limits; the primary pool already has failover.
- **Rejected:** routing audio and embeddings through `EXTRA_UPSTREAMS`.

## 2026-11 Optional chat memory in a separate database, style layer by retrieval
- **Decision:** memory lives in its own Postgres (`MEMORY_DATABASE_URL`), off by default (`MEMORY_ENABLED`), owner derived only from the verified token, per-chat consent, retention limits. Style layer is retrieval of "peer message -> author's reply" pairs; embeddings optional (`EMBEDDINGS_ENABLED`, default off; pg_trgm + full text otherwise).
- **Why:** privacy (other people's texts expire after `STYLE_RETENTION_DAYS`, deletion works even when disabled) and keeping the auth database separate.
- **Rejected:** fine-tuning on chat history; sharing the auth database; automatic collection of whole histories.

## 2026-11 Self keep-alive for Render free tier
- **Decision:** the server pings its own public `/healthz` every 10 min. Render `autoDeploy` is ON for `master` (verified 2026-11-05): every merge deploys.
- **Why:** the free instance sleeps after about 15 min idle; the port is bound before the DB is ready so cold starts answer `/healthz` at once.
- **Rejected:** relying on external pings only (kept as the more reliable option, not a replacement).

## 2026-11-05 Best-of candidates chosen from measured upstream outcomes
- **Decision:** `BEST_OF_MODELS=glm-5.3,DeepSeek-V4.1-Flash` (kimi-k3 removed).
- **Why (zg_upstream_events, last 3 days):** glm-5.3 182 ok / 14 client_error, p50 12.7 s; DeepSeek-V4.1-Flash 26 ok / 48 timeout; kimi-k3 key1 24/24 forbidden, key2 2 ok / 8 timeout; judge DeepSeek-V4-Pro 3 ok / 4 timeout at 8 s. kimi only added waiting time.
- **How to re-check:** `select model, key_label, outcome, count(*), percentile_cont(0.5) within group (order by latency_ms) from zg_upstream_events where ts > now() - interval '3 days' group by 1,2,3;` and the evals runner.
- **Rejected:** keeping three candidates "for quality" without evidence that the third ever answers in time.
