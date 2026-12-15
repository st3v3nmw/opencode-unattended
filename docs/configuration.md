# Configuration

`opencode-unattended` is configured inside the `plugins` array of your OpenCode config file (such as `~/.config/opencode/opencode.jsonc` or a project-local `opencode.jsonc`).

Unknown keys under top-level `options`, `judge`, `judge.promptCache`, `auditLog`, `sandbox`, and `projects` are rejected at startup so a misspelled option never fails open.

## Full example

```jsonc
{
  "plugins": [
    {
      "package": "opencode-unattended",
      "options": {
        "judge": {
          "provider": "openrouter",
          "model": "anthropic/claude-haiku-5.5",
          "modality": "completion",
          "promptCache": { "ttl": "1h" },
          "stopAfter": 5,
          "retryFor": "30m"
        },
        "sandbox": {
          "enabled": true,
          "network": {
            "allow": ["proxy.golang.org", "sum.golang.org", "*.github.com"]
          },
          "filesystem": {
            "~/.aws": "deny",
            "${project}/.env": "read-write"
          },
          "env": ["AWS_*", "!SSH_AUTH_SOCK"]
        },
        "projects": {
          "~/work/deploy-tools": {
            "sandbox": {
              "network": "deny",
              "filesystem": { "~/.kube/config": "read-only" },
              "env": ["!DEPLOY_TOKEN"]
            }
          }
        },
        "auditLog": { "enabled": true },
        "dataDir": "~/.local/state/opencode-unattended"
      }
    }
  ]
}
```

## Reviewer (`judge`)

| Key | Type | Default | Notes |
| --- | --- | --- | --- |
| `provider` | `"openrouter"` \| `"openai-compatible"` | *required* | Selects the API provider and default `baseURL`. |
| `model` | `string` | *required* | Model identifier sent to the endpoint. |
| `baseURL` | `string` | provider default | Must be an `http://` or `https://` URL. Required for `openai-compatible`; optional override for `openrouter`. |
| `modality` | `"completion"` \| `"decision"` | `"completion"` | `"decision"` is supported by `openrouter` only. |
| `promptCache` | `{ enabled?: boolean, ttl?: string }` | off | Completion modality only. Presence enables caching with default `ttl` of `"1h"`. |
| `stopAfter` | integer >= 1 | `5` | Consecutive denials before telling the agent to stop and ask in chat. |
| `retryFor` | duration string | `"30m"` | Total retry window for transient outages (`429`, `5xx`, timeouts, network errors). Set `"0s"` to disable retries. |

### API key (`OPENCODE_UNATTENDED_API_KEY`)

The reviewer reads its API key strictly from the `OPENCODE_UNATTENDED_API_KEY` environment variable (never from the config file).

- With `provider: "openrouter"` (and no custom `baseURL`), the key is required. If it is unset, the plugin logs a startup warning and immediately fails any review with a configuration error rather than waiting on retries.
- With `provider: "openai-compatible"` (such as Ollama or llama.cpp), the key is optional. If set, it is sent as `Authorization: Bearer <key>`.

### Providers and local models

**OpenRouter (recommended for accuracy and low cost):**

```jsonc
"judge": {
  "provider": "openrouter",
  "model": "anthropic/claude-haiku-5.5"
}
```

**Local Ollama or llama.cpp:**

```jsonc
"judge": {
  "provider": "openai-compatible",
  "model": "qwen2.5:14b",
  "baseURL": "http://localhost:11434/v1",
  "retryFor": "2m"
}
```

Setting a shorter `retryFor` (such as `"2m"` or `"30s"`) is helpful for local servers so a stopped Ollama daemon surfaces quickly instead of retrying for 30 minutes.

### Completion vs. decision modality

- `completion` (default): calls `/chat/completions` with a strict JSON schema returning `{"decision": "allow" | "deny", "reason": "..."}`. On denial, the agent receives the reviewer's one-sentence reason so it can adjust its approach.
- `decision`: calls `/decisions` (`https://openrouter.ai/api/alpha` on OpenRouter) on a model that scores yes/no questions directly, such as `typesafe/jev-1.14`. Requests with allow probability >= `0.5` are allowed. Because decision models return a probability and no prose, the audit log records `allow probability 0.xx` and denials return a generic message to the agent without a specific reason. `promptCache` is not supported with `decision`.

See [eval/README.md](../eval/README.md) for accuracy, wrongly-allowed rates, latency, and cost across both modalities.

### Prompt caching (`judge.promptCache`)

Setting `"promptCache": { "ttl": "1h" }` (or `{}` for the default 1h TTL) marks the static system prompt with `cache_control: { type: "ephemeral", ttl }` and sends `session_id: "opencode-unattended"` so OpenRouter routes requests to a warm cache. Valid durations use whole numbers and units: `ms`, `s`, `m`, `h`, `d`, `w`. The upstream provider determines which TTL values it accepts.

### Retries, timeouts, and turn-back limits

- Each HTTP attempt has a 60-second timeout.
- Transient failures (`HTTP 429`, `HTTP 5xx`, attempt timeouts, dropped connections, unreachable hosts) retry with doubling waits starting at 15 seconds and capped at 5 minutes (`15s`, `30s`, `60s`, `120s`, `240s`, `300s`), honoring `Retry-After` headers when they fit inside the remaining `retryFor` budget.
- On the first retry, the plugin logs a warning with the failure cause and retry window.
- Non-transient failures (`HTTP 400/401/403/404`, non-JSON replies, invalid response schemas, missing API key) fail immediately without retrying.
- Requests longer than 8,000 characters or carrying no specific resources (empty or `*` only) are turned back locally without calling the reviewer.
- Repeated identical denied requests within the same user turn are served from a per-session cache without re-calling the reviewer, and still count toward `judge.stopAfter`.

## Audit log and data directory

| Key | Type | Default | Notes |
| --- | --- | --- | --- |
| `auditLog.enabled` | `boolean` | `true` | Setting `false` disables audit logging, the `unattended_suggest` tool, and the `suggest-allow-rules` skill. |
| `dataDir` | `string` | `~/.local/state/opencode-unattended` | Holds audit logs, sandbox policy snapshots, and sandbox wrapper scripts. |

`dataDir` accepts `~` and path variables (`${home}`, `${config}`, `${data}`, `${state}`, `${cache}`, `${temp}`). It cannot use `${project}` or `${plugin}`. A relative `dataDir` resolves against the project directory OpenCode opened.

## Path variables

Path variables work in `sandbox.filesystem`, `projects` keys, and `dataDir` (with the restrictions noted):

| Variable | Resolves to |
| --- | --- |
| `${project}` | Project directory OpenCode opened (`sandbox.filesystem` only) |
| `${home}` | User home directory (`os.homedir()`) |
| `${config}` | `$XDG_CONFIG_HOME` or `~/.config` |
| `${data}` | `$XDG_DATA_HOME` or `~/.local/share` |
| `${state}` | `$XDG_STATE_HOME` or `~/.local/state` |
| `${cache}` | `$XDG_CACHE_HOME` or `~/.cache` |
| `${temp}` | System temp directory (`os.tmpdir()`) |
| `${plugin}` | Effective `dataDir` (`sandbox.filesystem` only) |

Leading `~` and `~/` expand to `${home}`. Relative paths in `sandbox.filesystem` resolve from `${project}`.

## Designing your OpenCode `permissions`

OpenCode evaluates `permissions` top to bottom and **the last matching rule wins**. Requests ending in `allow` or `deny` never reach the reviewer; only requests ending in `ask` are reviewed.

Recommended ordering:

1. Broad fallback: `{ "action": "*", "resource": "*", "effect": "ask" }`
2. Broad action rules: `shell`, `webfetch`, `external_directory` set to `ask`; safe local tools (`read`, `grep`, `glob`, `edit`) set to `allow`.
3. Trusted `allow` rules for frequent, safe commands and doc hosts (which you can grow over time using `opencode-unattended suggest`).
4. Hard `deny` rules for commands you never want run, even with approval (for example `rm -rf *`, `sudo *`).
5. Sensitive-file overrides at the very end (for example `{ "action": "*", "resource": "*.env", "effect": "ask" }`) so they override earlier broad `read`/`edit` allows.

## Legacy option compatibility

Earlier versions used `judge.apiStyle`, `judge.escalateAfter` (or top-level `escalateAfter`), `auditDir`, `judge.timeout` / `judge.timeoutMs`, and top-level `context`. These keys remain accepted (with newer names taking precedence, and `timeout`/`timeoutMs`/`context` ignored) so existing configs keep loading while you migrate.
