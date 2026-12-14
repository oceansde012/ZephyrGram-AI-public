# evals

A small plain-node harness (no dependencies) that sends synthetic chat cases to the proxy and scores replies with deterministic checks.

```bash
export EVAL_BASE_URL=https://<service>.onrender.com   # or --base
export EVAL_TOKEN=...                                  # an API token from POST /admin/tokens, or --token
npm run eval -- --models best-of,glm-5.3 --limit 10 --out evals/out.json
```

| Flag | Meaning |
|---|---|
| `--base`, `--token` | proxy URL and Bearer token. Prefer the env vars `EVAL_BASE_URL`, `EVAL_TOKEN` (a flag shows up in shell history and process lists). The token is redacted from errors and never written to the report; plain `http://` (except localhost) triggers a warning |
| `--models a,b,c` | models to compare (default `auto`); `best-of` is allowed |
| `--limit N` | first N cases only |
| `--tag T` | only cases with tag `T` (`short`, `group`, `bot-trap`, ...) |
| `--out file` | write the JSON report (replies, check details, latencies, summary) |
| `--judge MODEL` | optional LLM judge, scores 1-5 per reply through the same proxy; off by default |
| `--pause-ms` | pause between requests (default 1500). Requests are always sequential |
| `--cases file` | alternative cases file |

Each cost real tokens: `best-of` uses about 2.3-3.4x per case. Start with `--limit`.

## Cases

`cases.jsonl`: one JSON object per line, all synthetic (Ukrainian and Russian): `{id, tags, messages:[{role,content}], checks:{...}}`. Scenarios: short casual replies, long user message, "you ignore my prompts" complaint, requests tempting a reply over 50 characters, group chat with several speakers, plain questions, emotional messages, mixed uk/ru, "are you a bot?" trap, links, voice-note transcripts, empty-ish messages like "ок".

## Checks (`checks.js`)

Always: `not_empty`, `no_disclosure` (no "as an AI" / "я ШІ" / "я языковая модель" style text, unless `allow_disclosure: true`), `latency` (default max 45000 ms). Default on: `no_markdown` (headers, bullets, numbered lists, bold, code fences; disable with `no_markdown: false`) and `language`. Per case: `max_chars`, `min_chars`, `lang` (`match` default, `uk`, `ru`, `any`), `max_latency_ms`.

Language is judged by letters: `і ї є ґ` mean Ukrainian, `ы э ъ ё` mean Russian. Expectation `match` follows the last user message; a reply with no distinguishing letters (e.g. "ок") passes, and a reply fails only when it has more letters of the other language than of the expected one.

The table prints per model: HTTP success, cases passing every check, pass rate per check, median latency and the judge average. Unit tests: `test/evals_checks.test.js`.
