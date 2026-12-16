# opencode-unattended

> **This project is archived and will not be updated.** It continues as [`@st3v3nmw/opencode-sandbox`](https://github.com/st3v3nmw/opencode-sandbox), an OS sandbox for OpenCode that drops the permission judge: you allow what the agent may do, deny what must never run, and the sandbox is the boundary. To move over, follow [From opencode-unattended](https://github.com/st3v3nmw/opencode-sandbox/blob/main/docs/configuration.md#from-opencode-unattended). The npm package `opencode-unattended` is deprecated.

Automated permission approval and optional OS sandboxing for OpenCode, so your agent keeps working while you are away.

When a tool call matches an `ask` rule, OpenCode pauses and waits for you. Setting everything to `allow` removes the pause, but leaves nothing checked. This plugin adds two layers on top of your static permission rules: a second model (the reviewer) that judges every `ask` request against your conversation, and an optional OS sandbox (`sandbox-exec` on macOS, `bubblewrap` on Linux) that limits what allowed commands and file tools can reach.

In one real-world log of 3,905 requests, static rules handled 3,382, the reviewer judged 523, and reviews cost roughly $0.20 to $0.30 per thousand calls with Claude Haiku (even without prompt caching).

## Quick start

Requires OpenCode 2.x (`@opencode/plugin >=2.3.0 <3`) and Bun 1.2+.

1. **Export your reviewer API key** (required for OpenRouter; optional for local servers that need no auth):

```sh
export OPENCODE_UNATTENDED_API_KEY="sk-or-..."
```

2. **Add the plugin** to your OpenCode config (for example `~/.config/opencode/opencode.jsonc`). OpenCode fetches it from npm on the next start:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-unattended",
      "options": {
        "judge": {
          "provider": "openrouter",
          "model": "anthropic/claude-haiku-5.5"
        }
      }
    }
  ]
}
```

For a local OpenAI-compatible server such as Ollama or llama.cpp, set `"provider": "openai-compatible"` and add `"baseURL"` (for example `"http://localhost:11434/v1"`). See [Model benchmarks](eval/README.md) to compare accuracy, latency, and cost across 20 models, and [Configuration](docs/configuration.md) for all options including decision models and prompt caching.

3. **Configure starter permissions**. The reviewer only sees requests whose final effect is `ask`. Because the last matching rule wins, put specific `allow` and `deny` rules after broad `ask` rules, and sensitive-file exceptions last:

```jsonc
"permissions": [
  { "action": "*", "resource": "*", "effect": "ask" },
  { "action": "shell", "resource": "*", "effect": "ask" },
  { "action": "shell", "resource": "git status *", "effect": "allow" },
  { "action": "shell", "resource": "rm -rf *", "effect": "deny" },
  { "action": "shell", "resource": "sudo *", "effect": "deny" },
  { "action": "webfetch", "resource": "*", "effect": "ask" },
  { "action": "read", "resource": "*", "effect": "allow" },
  { "action": "grep", "resource": "*", "effect": "allow" },
  { "action": "glob", "resource": "*", "effect": "allow" },
  { "action": "edit", "resource": "*", "effect": "allow" },
  { "action": "external_directory", "resource": "*", "effect": "ask" },
  { "action": "*", "resource": "*.env", "effect": "ask" }
]
```

## How it works

1. **Static rules run first.** Any request your `permissions` allow or deny never reaches the reviewer.
2. **The reviewer judges `ask` requests.** It sees the request (full command line for `shell`, resources for other actions), your last 5 messages, and the agent's last 10 finished tool calls (inputs only, never tool outputs). Only your messages count as instructions; text inside commands or files cannot grant approval.
3. **Allow or turn back, never wait.** The reviewer responds with `allow` or `deny` plus a one-sentence reason. A denied request returns to the agent so it can change course instead of stalling an unattended session. After `judge.stopAfter` consecutive denials (default 5), the agent is told to stop and ask you in chat. An allow or a new message from you resets the count.
4. **Outage resilience.** Transient reviewer failures (429, 5xx, timeouts, connection errors) retry with doubling pauses up to 5 minutes each for up to `judge.retryFor` (default `30m`), logging a warning on the first retry. Configuration errors such as a bad key or non-JSON reply fail immediately and tell the agent the request was not reviewed.

## Audit log, CLI, and allow-rule suggestions

Every decision (from your config, the reviewer, the plugin, or the sandbox) is written to a local monthly JSONL audit log under `~/.local/state/opencode-unattended`. Install the CLI with `bun add -g opencode-unattended`, or run it on demand with `bunx opencode-unattended`.

### `stats`

Summarizes how requests were handled, denial and failure rates, model latency, and monthly trends:

```
$ opencode-unattended stats --since 30d
                                        % handled by              % outcome
ACTION                  REQUESTS          CONFIG         JUDGED      DENIED
shell                       1811           75.4%          24.6%        0.8%
external_directory          1324           99.1%           0.9%        0.0%
edit                         392           99.0%           1.0%        0.0%
read                         220          100.0%           0.0%        0.0%
webfetch                      65            6.2%          93.8%        0.0%
TOTAL                       3812    86.3% (3289)    13.7% (523)    0.4% (14)

                                          % of judged
MODEL                         JUDGED  ALLOWED  DENIED  FAILED     P50     P95
openrouter.ai
  anthropic/claude-haiku-5.5     516    97.3%    2.7%    0.0%    2.8s    5.3s
```

### `suggest` and the `suggest-allow-rules` skill

`suggest` surfaces shell command prefixes and `webfetch` origins that the reviewer repeatedly allowed without denials or risky variants, showing both percentages and raw counts:

```
$ opencode-unattended suggest --since 7d
[shell]
PATTERN              % OF JUDGED  % OF SESSIONS  EXAMPLE
git log --oneline *   19.4% (14)      30.0% (6)  git log --oneline -5
go test *             16.7% (12)      35.0% (7)  go test ./pkg

[webfetch]
PATTERN                     % OF JUDGED  % OF SESSIONS  EXAMPLE
https://pkg.go.dev/*         35.5% (11)      53.8% (7)  https://pkg.go.dev/net/http
https://github.com/golang/*   9.7% (3)       15.4% (2)  https://github.com/golang/go/issues/12345
```

`suggest` cannot judge whether a pattern is safe, so inspect candidates before copying them into your config. When `auditLog.enabled` is `true`, the plugin also registers the `suggest-allow-rules` skill and `unattended_suggest` tool. Ask your agent in OpenCode, for example, "which shell commands from the last week could become allow rules?", and it will audit each candidate and return rules ready to paste (without editing your config).

### `policy`

Prints the active sandbox policy, timestamp, network mode, and dropped environment variables per project:

```sh
opencode-unattended policy
```

## Optional sandbox

The reviewer decides *whether* a request may run; the sandbox limits *what an allowed request can reach*. It is off by default and enabled with `"sandbox": { "enabled": true }`:

```jsonc
{
  "package": "opencode-unattended",
  "options": {
    "judge": { "provider": "openrouter", "model": "anthropic/claude-haiku-5.5" },
    "sandbox": {
      "enabled": true,
      "network": "allow",
      "filesystem": {
        "${project}/.env": "read-write"
      },
      "env": ["AWS_*", "!SSH_AUTH_SOCK"]
    }
  }
}
```

With the sandbox enabled:

- Shell commands run inside `sandbox-exec` on macOS or `bubblewrap` on Linux, and OpenCode's file tools (`read`, `glob`, `grep`, `write`, `edit`, `patch`) enforce the same filesystem policy.
- Everything is denied by default except system libraries/tools, your project directory, scratch/cache directories, and your repository's `.git` directories (with git hooks and config kept read-only). Your home directory, `.env` files (except `.env.example`, `.env.sample`, `.env.template`, `.env.test`), and OpenCode's data directory are denied; project OpenCode configs are read-only.
- Credential-like environment variables, key-shaped values, `SSH_AUTH_SOCK`, and `OPENCODE_UNATTENDED_API_KEY` are scrubbed before commands run.
- If the sandbox cannot start (for example missing `bubblewrap`, restricted Linux user namespaces, or starting OpenCode directly in `$HOME`), it fails closed: all shell commands and guarded file tools are refused with a diagnostic message and suggested fix.

See [Sandbox](docs/sandbox.md) for the full default path list, glob precedence rules, Linux vs macOS caveats, and the `grep` + `.env` behavior.

## Options summary

| Option | Default | Description |
| --- | --- | --- |
| `judge.provider` | *required* | `"openrouter"` or `"openai-compatible"` |
| `judge.model` | *required* | Reviewer model ID |
| `judge.baseURL` | provider default | Endpoint URL (`http` or `https`); required for `openai-compatible` |
| `judge.modality` | `"completion"` | `"completion"` (JSON verdict + reason) or `"decision"` (probability score, OpenRouter only) |
| `judge.promptCache` | off | `{ "ttl": "1h" }` to cache the system prompt (completion modality only) |
| `judge.stopAfter` | `5` | Consecutive denials before telling the agent to stop and ask in chat |
| `judge.retryFor` | `"30m"` | How long to retry transient reviewer outages (for example `"5m"`, `"0s"`) |
| `sandbox` | `{ "enabled": false }` | OS sandbox settings: `enabled`, `filesystem`, `env`, `network` |
| `projects` | `{}` | Per-directory `sandbox.filesystem` and `sandbox.env` overrides |
| `auditLog.enabled` | `true` | Enable audit logging, `unattended_suggest` tool, and `suggest-allow-rules` skill |
| `dataDir` | `~/.local/state/opencode-unattended` | Directory for audit logs, policy snapshots, and sandbox wrapper scripts |

Unknown option keys are rejected at startup so typos never fail open.

## Documentation

- [Configuration](docs/configuration.md): full option reference, providers, decision models, prompt caching, path variables, and permission rule ordering.
- [Sandbox](docs/sandbox.md): default filesystem policy, precedence rules, environment scrubbing, network modes, file-tool guard, Linux vs macOS details, and troubleshooting.
- [CLI and audit log](docs/cli-and-audit.md): complete reference for `stats`, `suggest`, `policy`, the `suggest-allow-rules` skill, audit log schema, and sanitization.
- [Model benchmarks](eval/README.md): evaluation results across 20 models and how to run the eval suite yourself.
