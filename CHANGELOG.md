# Changelog

All notable changes are listed here, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- An optional sandbox, off unless `sandbox.enabled` is set. Shell commands run inside `sandbox-exec` (macOS) or `bubblewrap` (Linux), and the file tools refuse the same paths. It doesn't change what is allowed, only what an allowed request can reach. Everything is denied except what programs need to run. Writes go to the project, scratch and cache directories and the repository's git directories, with hooks and config read-only. Your home directory, `.env` files and OpenCode's data are denied. `sandbox.filesystem` sets `deny`, `read-only` or `read-write` per path, and `projects` overrides it per directory. If it can't start, every shell command and file tool call is refused and the agent is told to stop and report why.
- Commands in the sandbox don't inherit credentials from your environment: variables named like one, values shaped like one, `SSH_AUTH_SOCK` and the reviewer's key are dropped. `sandbox.env` adds names or keeps one with `!NAME`.
- `opencode-unattended policy` prints what the sandbox protects in each project, where each entry came from, and whether it is running there.
- Audit entries for shell requests that were allowed carry `"sandboxed": true` while the sandbox is running, and each file tool call it refuses is logged as `by: "sandbox"`.
- Requests your rules deny are now in the audit log, with what they were for. OpenCode never passed them to the plugin, so they are read from the failed call.
- `stats` shows `SANDBOX` and `DENIED` columns.

### Changed

- **Breaking:** the plugin never prompts you. Every request is allowed or denied, so a session you walked away from is never left waiting. After `judge.stopAfter` (default 5; it was `escalateAfter`, which still works) turn-backs in a row, or a new message from you, the agent is told to stop and ask in chat, where your reply is the reviewer's next instruction. A request with no details to judge is turned back with the advice to allow it in your rules.
- A reviewer that cannot be reached is retried with doubling pauses (15 s, 30 s, up to 5 minutes each) for up to 30 minutes from the first attempt, requests and pauses together. After that the agent is told the request was not reviewed and is not refused. The 60-second pause in which every request went to you is gone, and a failure that retrying cannot fix, such as a rejected key, is turned back at once with its cause.
- One call to the reviewer may take 60 s, up from 30 s.
- A `judge.timeout` or `judge.timeoutMs` option is now ignored, rather than refused or applied.
- `PROMPTED` in `stats` counts only entries older versions wrote, and `FAILED` also counts reviewers that could not be reached.

## [0.1.3] - 2026-11-24

### Changed

- `suggest` no longer adds a note when a suggested shell rule has an option between the command and its subcommand, such as `git -C app *`. The note about nearby ask and deny rules stays.

## [0.1.2] - 2026-11-23

### Added

- Decision models as reviewers. Set `judge.modality` to `"decision"` and the plugin asks a model that scores yes/no questions, such as `typesafe/jev-1.14`, instead of one that writes an answer. It allows at a probability of 0.5 or above, and the audit log records the probability as the reason.
- An `eval/` README with results for 20 models.

### Changed

- **Breaking:** `judge.provider` is required and replaces `judge.apiStyle`. Use `"openrouter"`, which needs only `judge.model`, or `"openai-compatible"` with a `judge.baseURL` for any other chat completions server. The old `apiStyle` is still read as an alias for now.
- The reviewer allows or denies. A denied request goes back to the agent with the reason, and after five denies in a row (`judge.escalateAfter`) you are asked. An allow starts the count again.
- Every reason the reviewer gives is written to the audit log.
- Eval results are stored per provider, and the eval reports speak of requests that were wrongly allowed or wrongly denied.
- The source is grouped into `judge`, `audit` and `suggest` folders.

## [0.1.1] - 2026-11-22

### Changed

- `suggest` prints a table, the options are regrouped, and the README is rewritten.
- The `unattended` command alias is gone. Use `opencode-unattended`.

## [0.1.0] - 2026-11-22

First release. A reviewer model answers OpenCode permission requests so the agent keeps working while you are away. It comes with a monthly audit log, `stats` and `suggest` commands for finding allow rules, and an `opencode-unattended` CLI.

[Unreleased]: https://github.com/st3v3nmw/opencode-unattended/compare/v0.1.3...HEAD
[0.1.3]: https://github.com/st3v3nmw/opencode-unattended/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/st3v3nmw/opencode-unattended/releases/tag/v0.1.2
[0.1.1]: https://github.com/st3v3nmw/opencode-unattended/releases/tag/v0.1.1
[0.1.0]: https://github.com/st3v3nmw/opencode-unattended/releases/tag/v0.1.0
