# CLI and Audit Log

Install the CLI globally with `bun add -g opencode-unattended`, or run it via `bunx opencode-unattended <command>`. From a local checkout you can also use `bun run stats`, `bun run suggest`, and `bun run policy`.

Global flags:

- `opencode-unattended --help` (`-h`)
- `opencode-unattended --version` (`-v`)

All commands accept `--name value` and `--name=value`, and reject unknown options or missing values so typos cannot silently change reports.

## `stats`

Summarizes requests from the local audit log across actions, judge models, and calendar months.

```sh
opencode-unattended stats [options]
```

| Option | Default | Description |
| --- | --- | --- |
| `--since` | `180d` | Window start: duration (`30d`, `4w`, `12h`, `90m`) or date (`2026-11-01`). |
| `--until` | now | Window end, same formats. A date-only value (`2026-11-01`) includes the entire UTC day. |
| `--project` | all | Filter to entries whose `directory` contains `TEXT`. |
| `--top` | off | List the most frequent `deny`, `error`, or legacy `ask` items. |
| `--limit` | `8` (`10` for `--top`) | Show the N busiest actions, models, and `--top` items (`0` shows all). |
| `--data-dir` | `~/.local/state/opencode-unattended` | Override the data directory. |

### Reading the output

- **Header line**: shows the active UTC date range and any `--project` filter.
- **Action table**: splits percentages into two groups. `% handled by` (`CONFIG`, `JUDGED`, plus `SANDBOX` when the file-tool guard refused at least one call) sums to 100%. `% outcome` shows `DENIED` (and legacy `PROMPTED` only if older audit entries exist). When shell commands ran inside the sandbox, a summary line underneath reports how many allowed shell commands were sandboxed.
- **Model table**: groups reviewed requests by provider host and model ID, showing `ALLOWED`, `DENIED`, `FAILED` (`error` + `unavailable`), and `P50`/`P95` latencies.
- **Monthly table**: tracks request volume, judge share, `ALLOWED`, `DENIED`, `FAILED`, and latencies per UTC month.

Examples:

```sh
opencode-unattended stats --since 30d
opencode-unattended stats --since 2026-11-01 --until 2026-11-30 --project my-api
opencode-unattended stats --since 14d --top deny --limit 15
opencode-unattended stats --since 7d --top error
```

## `suggest`

Analyzes audit logs and OpenCode session history to propose candidate `allow` rules for `shell` and `webfetch`.

```sh
opencode-unattended suggest [options]
```

| Option | Default | Description |
| --- | --- | --- |
| `--since` | `7d` | Window start (`30d`, `4w`, `12h`, or date). |
| `--config` | auto | Path to an OpenCode config file to read existing permission rules from; repeatable in precedence order. Defaults to `opencode.jsonc` and `opencode.json` in `$XDG_CONFIG_HOME/opencode` (or `~/.config/opencode`), then the current directory. |
| `--data-dir` | `~/.local/state/opencode-unattended` | Override the data directory. |
| `--db` | `~/.local/share/opencode/opencode.db` | OpenCode SQLite database read (read-only) to check shell history for unsafe variants. |
| `--no-history` | off | Skip reading the SQLite database and rely on the audit log alone. |
| `--min-uses` | `3` | Minimum number of times the reviewer must have allowed a pattern. |
| `--action` | all (`shell`, `webfetch`) | Limit output to specific actions; repeatable. |
| `--json` | off | Emit structured JSON instead of tables. |

### How candidates are filtered

- **Shell**: proposes literal prefixes allowed at least `--min-uses` times with zero reviewer denials or legacy asks. Always excludes interpreters and dangerous tools (`sh`, `python3`, `node`, `sed`, `awk`, `xargs`, `curl`, `rm`, `sudo`, etc.), risky subcommands (`delete`, `push`, `publish`, `install`, `exec`, etc.), bare multiplexers (`git`, `docker`, `cargo`, `npm`, `go`, `kubectl`, etc. must include a subcommand), and any prefix ever seen with redirects (other than `/dev/null` or `2>&1`), command substitution, or `..` traversal in either the audit log or session history. Commands not found on `PATH` (and not shell builtins) are skipped and listed in a footer.
- **Webfetch**: proposes `https://<host>/*` (or owner-scoped prefixes like `https://github.com/<owner>/*` on multi-tenant hosts). Withholds plain `http://`, private/local hosts, and any origin or owner whose requests ever carried a query string, credentials, or a reviewer refusal.
- **Config awareness**: drops patterns already covered by an existing `allow` rule, withholds patterns overlapping specific `ask`/`deny` rules, and adds a `note:` warning when nearby `ask`/`deny` rules share a prefix with a shell candidate.

### Using the bundled `suggest-allow-rules` skill

When `auditLog.enabled` is `true`, the plugin registers the `suggest-allow-rules` skill and the read-only `unattended_suggest` tool inside OpenCode. Ask your agent, for example:

> "Which shell commands and webfetch hosts from the last 30 days should become allow rules?"

The agent runs `suggest` (or falls back to `unattended_suggest`), inspects each candidate for hidden flags or side effects, marks each as accept, narrow, merge, or reject, and prints ready-to-paste JSON rules without modifying your config.

## `policy`

Displays the effective sandbox policy snapshot recorded the last time OpenCode started in each project with `sandbox.enabled: true`.

```sh
opencode-unattended policy [options]
```

| Option | Default | Description |
| --- | --- | --- |
| `--project` | all | Only show projects whose directory contains `TEXT`. |
| `--data-dir` | `~/.local/state/opencode-unattended` | Override the data directory. |

Each project section displays:

- Sandbox status (`running` or `not running (<reason>)`) and UTC timestamp of the last start.
- Effective filesystem entries ordered from least specific to most specific (`PATH`, `LEVEL`, `SOURCE`).
- Any detected gaps (for example a macOS pattern too large to list for rename protection).
- Network mode (`allow`, `deny`, or `loopback`).
- Dropped environment variable names and why each was scrubbed (`judge`, `default`, `name`, `value`, `config`).

When you disable the sandbox for a project (`sandbox.enabled: false`) and start OpenCode there, its stale snapshot is removed automatically.

## Audit log format and retention

Logs are stored under `<dataDir>` (default `~/.local/state/opencode-unattended`) with `0700` directory and `0600` file permissions:

- Monthly files: `audit-YYYY-MM.jsonl` (UTC month).
- Symlink: `audit.jsonl` pointing to the latest monthly file.
- Retention: on plugin startup, files whose month ended more than 6 months ago are pruned automatically.

### Sanitization

Before writing an entry:

- Paths matching your home directory are shortened to `~`.
- `webfetch` URLs drop fragments and passwords, replace any username with `redacted`, and collapse query strings to a bare `?` (so `suggest` still knows a query was present without storing its value).
- Requests allowed by static `config` rules omit `resources` (`[]`); denied config requests keep `resources` so you can inspect what was blocked.
- Individual resource strings and `why` reasons are truncated at 500 characters.

### Entry schema

Each line is a JSON object with these fields:

| Field | Type | Notes |
| --- | --- | --- |
| `time` | `number` | Unix timestamp in milliseconds |
| `sessionID` | `string` | OpenCode session ID |
| `directory` | `string` | Project directory (home shortened to `~`) |
| `action` | `string` | Permission action (`shell`, `webfetch`, `read`, `edit`, etc.) |
| `resources` | `string[]` | Sanitized commands, URLs, or paths (`[]` for config allows) |
| `effect` | `"allow"` \| `"deny"` \| `"ask"` | Final outcome (`"ask"` appears only in logs from older versions) |
| `by` | `"config"` \| `"judge"` \| `"plugin"` \| `"sandbox"` | Component that made the decision |
| `judge` | `string?` | Reviewer model ID (when the reviewer was called) |
| `provider` | `string?` | Reviewer host (for example `openrouter.ai`) |
| `latency` | `number?` | Reviewer call duration in milliseconds |
| `reason` | `string?` | Plugin decision reason: `unconfigured`, `error`, `unavailable`, `too_long`, `unparsed`, `deny_limit`, `cached` (plus legacy `ask_limit`) |
| `why` | `string?` | Reviewer reason or decision-model score note |
| `error` | `string?` | Error message on failed or unavailable reviewer calls |
| `sandboxed` | `true?` | Set on allowed `shell` requests when the sandbox is active |
