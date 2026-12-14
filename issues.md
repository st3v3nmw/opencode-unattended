# macOS Sandbox Issues

Static audit findings for the macOS Seatbelt sandbox (`src/sandbox/wrapper.ts`, `src/sandbox/paths.ts`, `src/sandbox/policy.ts`). Not yet reproduced locally on macOS.

## Case-insensitivity for nonexistent paths

`seatbeltPattern()` in `src/sandbox/paths.ts` ignores `glob.insensitive` and emits case-sensitive POSIX extended regular expressions. On case-insensitive APFS, existing files normalize through the kernel vnode path (so `sub/.ENV` matches when `sub/.env` already exists), while creating a brand-new path with alternate casing such as `fresh/.ENV` or `OPENCODE.JSON` (when `opencode.json` does not exist) can bypass a lowercase rule.

In `src/sandbox/wrapper.ts`, `ancestors()` also calls `within(dir, entry.path)` without passing `entry.insensitive`, which can omit `file-read-metadata` rules when a config path's casing differs from a denied ancestor.

## Cross-process inspection

Unlike Linux (`--unshare-pid --proc /proc`), `seatbeltProfile()` starts with `(allow default)` and does not restrict `process-info*`. Commands do not inherit scrubbed environment variables, though a sandboxed process can still inspect other same-UID processes (for example with `ps eww`) unless `process-info*` is narrowed to `(target self)` or child processes.

## Full Xcode developer directory

`SYSTEM.darwin` in `src/sandbox/policy.ts` opens `/Library/Developer/CommandLineTools` but not `/Applications/Xcode.app`. On machines where `xcode-select` points to full Xcode, shims such as `/usr/bin/git` and `xcrun` fail unless `/Applications/Xcode.app` is opened.

## New PTY slave devices

`DEVICES.darwin` in `src/sandbox/policy.ts` opens `/dev/ptmx` and `/dev/tty` without `/dev/ttys*`. Inherited controlling terminals work, while commands that allocate a fresh PTY slave (for example via `openpty()`) are denied access to the new `/dev/ttysNNN` node.
