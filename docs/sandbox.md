# Sandbox

The reviewer model decides whether a request makes sense for your task. The optional sandbox enforces hard OS boundaries on what an allowed request can access, even if the agent or reviewer makes a mistake.

The sandbox is off by default. Enable it with:

```jsonc
"sandbox": {
  "enabled": true
}
```

## Architecture and threat model

When enabled, the sandbox acts in two places:

1. **Shell wrapper**: Every `shell` tool execution is wrapped in `/usr/bin/sandbox-exec` (macOS Seatbelt) or `bwrap` (Linux bubblewrap) via a generated script in `<dataDir>/sandbox/`.
2. **File-tool guard**: Because OpenCode's built-in file tools (`read`, `glob`, `grep`, `write`, `edit`, `patch`) run inside the OpenCode process rather than a subshell, the plugin wraps them to enforce the same filesystem policy before execution.

If the sandbox cannot start, it **fails closed**: every shell command and guarded file tool throws an error instructing the agent to stop, report the cause, and propose the specific fix. Starting OpenCode in `$HOME` (or a directory containing `$HOME`, such as `/`) is also refused, because making `${project}` writable would open your entire home directory.

## Default filesystem policy

The default policy starts by denying `/` and opens only what programs and development workflows need:

- **Read-write**:
  - `${project}` (your current project directory)
  - `${temp}` and `/tmp`
  - `${cache}` (and `~/Library/Caches` on macOS)
  - Project repository `.git` directories (including linked worktree and submodule git dirs, stopping below `$HOME` so a `~/.git` dotfiles repo is not exposed to every project)
  - Package caches: `~/.cargo/registry`, `~/.cargo/git`, `~/.cargo/.package-cache`, `~/.cargo/.package-cache-mutate`, `~/.cargo/.global-cache`, `~/go/pkg`
  - Template env files inside the project: `${project}/**/.env.example`, `.env.sample`, `.env.template`, `.env.test`
  - Standard devices (`/dev/null`, `/dev/zero`, `/dev/tty`, `/dev/ptmx`, plus platform stream/pty devices)
- **Read-only**:
  - System paths (`/usr`, `/bin`, `/sbin`, `/etc`, plus `/lib*`, `/opt`, `/sys`, `/snap`, `/run/systemd/resolve`, `/home/linuxbrew/.linuxbrew` on Linux; `/System`, `/Library/Developer/CommandLineTools`, `/private/var/select`, `/private/var/db/timezone`, `/opt/homebrew`, and networkd plist on macOS)
  - `$PATH` directories outside `${project}` and `$HOME` itself
  - Developer toolchains and git settings: `~/.rustup`, `~/.cargo/bin`, `~/.cargo/config.toml`, `~/.nvm`, `${data}/uv`, `~/.ssh/config`, `~/.gitconfig`, `${config}/git`, plus global git config includes and global ignore file
  - Git hooks and config inside project repositories (`hooks`, `config`, `config.worktree`, and submodule equivalents) so a command cannot plant hooks that execute later
  - OpenCode configuration and plugin state: `${config}/opencode`, `${project}/opencode.json`, `${project}/opencode.jsonc`, `${project}/.opencode`, `${cache}/opencode/bin`, `${plugin}`, and `${data}/opencode/tool-output`
- **Denied**:
  - `/` (everything not explicitly opened)
  - `${home}` (credentials such as `~/.ssh` keys, `~/.aws`, `~/.gnupg`, `~/.netrc`, browser profiles)
  - `${project}/**/.env` and `${project}/**/.env.*` (except the four template names above)
  - `${data}/opencode` (except `tool-output`, which is read-only)

Run `opencode-unattended policy` after starting OpenCode in a project to see the exact resolved list in precedence order.

## Customizing filesystem rules (`sandbox.filesystem` and `projects`)

`sandbox.filesystem` maps paths or patterns to `"deny"`, `"read-only"`, or `"read-write"`:

```jsonc
"sandbox": {
  "enabled": true,
  "filesystem": {
    "${project}/.env": "read-write",
    "~/shared-docs": "read-only",
    "${project}/secrets/**": "deny"
  }
}
```

### Wildcards

- `*` matches any characters within a single path segment.
- `?` matches a single character within a path segment.
- `**` matches zero or more directory segments and must be a whole segment (for example `${project}/**/.env`, never `a**b`). A trailing `/**` is redundant because every entry already covers paths beneath it.

### Precedence rules

When multiple entries match a path, the winner is chosen in this order:

1. **More named segments** (excluding `**`, so `${project}/.env` and `${project}/**/.env` tie on segment count).
2. **More plain (non-wildcard) segments** (so `${project}/.env` beats `${project}/**/.env`).
3. **Later layer**: `default` < `config` (`sandbox.filesystem`) < `project` (`projects[dir].sandbox.filesystem`).
4. **Stricter level**: `read-write` < `read-only` < `deny`.

### Per-project overrides (`projects`)

`projects` maps a concrete directory path (no `*`, `?`, or `${project}`) to project-specific `sandbox.filesystem` and `sandbox.env` overrides. If multiple keys enclose the current project, only the deepest enclosing directory applies:

```jsonc
"projects": {
  "~/work": {
    "sandbox": {
      "filesystem": { "~/work/shared": "read-only" }
    }
  },
  "~/work/api": {
    "sandbox": {
      "filesystem": { "${project}/.env": "read-write" },
      "env": ["!STRIPE_TEST_KEY"]
    }
  }
}
```

## Environment scrubbing (`sandbox.env`)

Before any shell command runs, the plugin strips variables from both OpenCode's hook environment and the wrapper script via `/usr/bin/env -u`:

- **Always dropped (cannot be kept)**: `OPENCODE_UNATTENDED_API_KEY`.
- **Dropped by default**: `SSH_AUTH_SOCK`, `SECURITYSESSIONID`.
- **Dropped by name**: any variable matching `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `API_KEY`/`APIKEY`, `PRIVATE_KEY`/`PRIVATEKEY`, `CREDENTIAL`, or `AUTH` (excluding `AUTHOR`, so `GIT_AUTHOR_NAME` stays intact).
- **Dropped by value**: values shaped like common keys (OpenAI `sk-`, GitHub `gh*_`/`github_pat_`, GitLab `glpat-`, Slack `xox*-`, AWS `AKIA`/`ASIA`, Google `AIza`, npm `npm_`, Hugging Face `hf_`, PyPI `pypi-`, JWTs, PEM private keys, or URLs containing `user:pass@`).

Use `sandbox.env` (and `projects[dir].sandbox.env`) to drop extra names/patterns or keep specific ones with a leading `!`:

```jsonc
"env": ["AWS_*", "CORP_*", "!SSH_AUTH_SOCK"]
```

Variables dropped at startup (names and reasons only, never values) appear in `opencode-unattended policy`. Variables that appear later in a shell call's environment are also scrubbed dynamically.

## Network isolation (`sandbox.network`)

| Value | Behavior | Platform |
| --- | --- | --- |
| `"allow"` (default) | Normal network access | macOS, Linux |
| `"deny"` | Blocks all network access and Unix sockets (such as `docker.sock`), plus `webfetch`, `websearch`, and `execute` | macOS, Linux |
| `"loopback"` | Allows only localhost/loopback addresses (and loopback `webfetch`) | macOS only |
| `{ "allow": ["host", "*.domain"], "webfetch": false, "websearch": false }` | Keeps OS network isolation (`bwrap --unshare-net` on Linux, Seatbelt `(deny network*)` on macOS) and routes HTTP/HTTPS (`HTTP_PROXY`/`HTTPS_PROXY`) and arbitrary TCP (`ALL_PROXY=socks5h://` plus `GIT_SSH_COMMAND` when any `:22` host is allowlisted) through a host-side filtering HTTP/CONNECT + SOCKS5 proxy, blocking private/loopback/metadata IPs, DNS rebinding, non-allowlisted `webfetch` URLs/redirects (unless `webfetch: true`, which still enforces SSRF/private-IP and redirect checks while letting OpenCode permissions/judge govern public URLs), `websearch` (unless `websearch: true`), and `execute` | macOS, Linux |

Setting `"loopback"` on Linux fails the sandbox probe at startup with a message advising `"deny"`, `"allow"`, or an allowlist object, because `bubblewrap` unshares either the entire network namespace or none of it.

Under an allowlist on Linux, the host proxy listens on a `0600` Unix domain socket under `<dataDir>/sandbox/` bind-mounted into `bwrap --unshare-net`, and a small in-sandbox bridge forwards private `127.0.0.1` `HTTP_PROXY`/`HTTPS_PROXY` connections over that socket. On macOS, the proxy listens on an ephemeral `127.0.0.1` port and the Seatbelt profile allows outbound traffic only to that exact port. Per-project overrides under `projects[dir].sandbox.network` replace the global setting for that directory.

## File-tool guard and `grep` with `.env` files

Because OpenCode's built-in `grep` tool searches files directly inside the host process (outside `bwrap`/`sandbox-exec`), the file guard refuses `grep` on any directory that contains a denied file.

In practice, because `${project}/**/.env` is denied by default, **any project containing a `.env` file will cause bare `grep` calls (or `grep` on `.`) to be refused** with a message telling the agent to search via `shell` (for example `rg`, which runs inside the OS sandbox where `.env` is masked).

If you want fast searches in sandboxed repos that contain `.env`:

- Allow read-only `rg *` in your OpenCode `permissions` so those fallback searches do not trigger reviewer calls, or
- Narrow `grep` calls to subdirectories without `.env` (for example `src/`), or
- Explicitly open `${project}/.env` in `sandbox.filesystem` if it only holds non-sensitive local config.

## Linux vs. macOS differences

| Area | macOS (`sandbox-exec`) | Linux (`bubblewrap`) |
| --- | --- | --- |
| Pattern matching | Evaluated by the kernel via Seatbelt regexes | Pre-expanded against existing files when the wrapper builds |
| Nonexistent files matching patterns | Protected before creation | Cannot be masked before creation (a command can create a new `.env` or `opencode.json` where none existed) |
| `**` depth and cache | Kernel matches arbitrary depth; directory-rename holds walk up to depth 8 | Expands matches up to depth 8, cached for ~15s (deeper or newly created matches within that window are not masked) |
| Process isolation | Shares host process namespace | Private PID namespace (`--unshare-pid --proc /proc`) and `--die-with-parent` |
| `sandbox.network: "loopback"` | Supported | Not supported |

Wrapper scripts and Seatbelt profiles are cached in `<dataDir>/sandbox/` and pruned automatically after 30 days unused.

## Prerequisites and troubleshooting

### Linux: `bwrap: not found`

Install `bubblewrap`:

```sh
sudo apt install bubblewrap   # Debian / Ubuntu
sudo dnf install bubblewrap   # Fedora / RHEL
sudo pacman -S bubblewrap     # Arch
```

### Linux (Ubuntu 24.04+): user namespace permission denied

Ubuntu 24.04 restricts unprivileged user namespaces via AppArmor. Either install an AppArmor profile for `bwrap` or allow unprivileged user namespaces:

```sh
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
```

Inside Docker or Podman containers, ensure the container has permission to create user namespaces. You can verify `bwrap` directly with:

```sh
bwrap --dev-bind / / true
```

### macOS: nested sandbox error

macOS does not permit starting `sandbox-exec` inside an already-sandboxed process. Launch OpenCode outside the outer sandbox, or set `"sandbox": { "enabled": false }`.

### Pattern covers too many directories

If a `sandbox.filesystem` glob exceeds the walk limit (200,000 directories or 3 seconds), narrow its prefix so it starts inside a smaller subtree (for example under `${project}` rather than `/` or `${home}`).
