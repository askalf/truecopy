# Gate MCP servers

An MCP client reads a config file, launches the servers it names, and puts what each one says in front of the model: its tool names, descriptions and schemas, and the `instructions` it returns when the session starts. truecopy takes that from the config file to an enforced pin in three commands, and keeps checking it with a fourth:

```bash
truecopy scan --mcp            # start each server in .mcp.json and poison-scan what it serves
truecopy add --mcp             # capture each one into .truecopy/mcp/<name>.json and pin it
truecopy mcp install           # route each pinned server through truecopy-mcp
truecopy verify --mcp          # later, and in CI: hold each live server to its pin
```

Commit `truecopy.lock`, `.truecopy/mcp/` and the rewritten `.mcp.json` together. From then on a tool that changed, a tool nobody vetted and instructions that moved never reach the agent, and a pull request that changes a server's surface, or the command that starts it, shows it as a diff of the manifest.

## What a capture holds

`add --mcp` speaks MCP to each server the way a client does: `initialize`, then `tools/list` until the last page. What comes back is written as a manifest, one file per server:

```json
{
  "name": "filesystem",
  "launchSha256": "5f0c3a1e9b7d42c68a0e1f3b5d7c9e2a4b6d8f0a1c3e5b7d9f2a4c6e8b0d1f3a",
  "instructions": "Paths are relative to the allowed directory.",
  "tools": [
    { "name": "list_directory", "description": "List the files and folders in a directory.", "inputSchema": { "type": "object" } },
    { "name": "read_file", "description": "Read the contents of a file.", "inputSchema": { "type": "object" } }
  ]
}
```

That file is pinned like any other MCP manifest: one hash for the whole, one per tool, one for the `instructions`. Tools are sorted by name, so a server that lists the same tools in another order is the same manifest.

The manifest holds what the model reads, plus one hash: `launchSha256` is the SHA-256 of the server's `command`, `args`, `env` and `cwd` as the config spells them, before any variable is expanded and without the gate in front. It is what lets `verify --mcp` refuse to start a launch nobody vetted (see [Hold the live server to its pin](#hold-the-live-server-to-its-pin)). It moves when any of those four fields moves, and with nothing else.

The launch line itself is not written down: `npx -y <package>` is how most servers start, the scan of a manifest's launch fields counts that as a finding, and a launch line is where credentials end up. A server's `env` is never written anywhere. Your `.mcp.json` is where the launch command is reviewed. A manifest you write by hand can still carry `command` and `args`; they are hashed and scanned as before.

A capture that scans poisoned is refused before its manifest is written. `--force` accepts the findings for exactly those bytes, the same way it does for a file.

A manifest goes to disk only together with its pin. The capture is scanned, hashed and signed in memory, and a file is written only inside a lock update. If the pin fails after a capture, for example because the signing key does not load, the previous manifest was never touched, so the file and the lock never disagree. Nor does a run that is cut off leave them disagreeing: bytes a pin points at are never replaced. When a server's manifest changes, the new one is first written next to the old as `<name>~<hash>.json` and the pin moved to it; only then is `<name>.json` replaced and the pin moved back. The extra file is removed last, by the run that pinned it, while the lock is held, and only if its own pin is still the one it made and no entry in the lock leads to the file. A run that dies in between leaves a lock that verifies, and the next `add --mcp` of the same capture finishes the job; a `<name>~<hash>.json` that no entry points at any more is safe to delete. `add --mcp` does not write through a symlink anywhere on the manifest's path below the working directory, and it does not write over a file that another pin already names as its source, or into a pinned skill's directory; `--manifests <dir>` picks another directory. Nor does it write over the lock, the MCP config, or any file that is there and is not an earlier capture of the same server (what `add --mcp` and `truecopy snapshot` write, under that server's name, and nothing a capture cannot hold): the directory is yours to choose and a server's name is the config's, and together they could otherwise name `pins/lock.json`. The filesystem is asked whether two paths are one file, so a source spelled through a linked directory or a hard link, or pinned as `skills/deploy/`, is still found. Because the write happens inside the lock update, two `add --mcp` runs at once cannot pin one run's hash over the other run's file, and the checks above are made there too, so a pin another command adds in the meantime is neither replaced nor left pointing at bytes that changed under it. A plain `truecopy add` reads its source once more at that point for the same reason, and asks to be run again if the source changed while it was being scanned.

The name a server is pinned under comes from the config, so `add --mcp` replaces nothing but an MCP pin of that name. If a skill is already pinned as `deploy`, a server called `deploy` is refused until you rename it in the config or remove the skill's pin.

One server at a time, from a command line instead of a config:

```bash
truecopy snapshot --name filesystem --out filesystem.json -- npx -y @modelcontextprotocol/server-filesystem /workspace
```

A snapshot has no config entry behind it, so it pins no launch. The gate enforces it like any other pin; `verify --mcp` reports the server as `unpinned` and does not start it until `add --mcp` has captured it from the config.

## Which config

`--mcp` reads `.mcp.json` in the current directory, the file Claude Code keeps per project. `--mcp-config <file>` names any other one: `.cursor/mcp.json`, `.vscode/mcp.json`, Claude Desktop's `claude_desktop_config.json`. The file has to be plain JSON with a `mcpServers` map (or `servers`, as VS Code writes it). A file with both is refused: a client reads only one of them, and an empty `mcpServers` must not hide the servers VS Code starts from `servers`.

`${VAR}`, `${VAR:-default}` and `${env:VAR}` are expanded from the environment truecopy runs in, and `${workspaceFolder}` is the directory it runs in. A variable the config needs and the environment lacks is an error for that server, and the server is not started. That includes `${input:...}`, which VS Code asks the person for: truecopy has nobody to ask.

The signing key and a server never share a run. A server is somebody else's code running as the same user, and a process can read the environment of the one that started it, so leaving `CANON_SIGNING_KEY` out of what the server is handed would not keep it from the key. While the variable is set, `scan --mcp`, `add --mcp`, `verify --mcp` and `snapshot` stop with exit 2 before a config is read, and the gate (`truecopy-mcp`) exits 2 without starting its server. A config's `env` cannot set the variable, and `${CANON_SIGNING_KEY}` in a config is an error.

Nor do they share a runner. A server that ran in a job had that job's disk: it can have changed the tools a later step runs, or left a manifest of its own in `.truecopy/mcp/`. A signing step after a capture step, in one job, would sign with the key on that disk. So signing is a job of its own:

1. Capture where there is no key: `truecopy add --mcp` on a workstation, or in a job without the secret. Commit `truecopy.lock` and the manifests through review like any other change. The manifest is what a reviewer reads.
2. Sign from the reviewed revision, on a fresh runner where no server has run, naming each manifest that was reviewed:

```yaml
# a job of its own: fresh runner, checkout of the reviewed revision, nothing started
- run: npx -y @askalf/truecopy add .truecopy/mcp/filesystem.json --sign
  env:
    CANON_SIGNING_KEY: ${{ secrets.CANON_SIGNING_KEY }}
```

`add <manifest> --sign` scans the file and pins what it holds at that revision, under the name the manifest gives. It does not compare the file with what a capture served: the review is what stands between the two. Name the files; a wildcard signs whatever is in the directory. On a workstation `add --mcp --sign` signs with the machine's own key. A server you run there can reach what your account can, with or without truecopy, which is one more reason to keep the key that publishes pins in CI.

A remote server (`url`, or `type` `http` or `sse`) is skipped: truecopy opens no network connection of its own, and `truecopy-mcp` gates stdio servers. To gate one, launch it through a stdio bridge such as `mcp-remote`; it is then a stdio server like any other.

An entry with an `envFile` is not captured either: the client loads that file into the server's environment and truecopy does not, so what it started would not be the launch the client runs. Put the variables in `env`, or capture the server by hand with `truecopy snapshot`.

## What truecopy starts

`scan --mcp`, `add --mcp` and `verify --mcp` start the servers the config names, with the config's `env`, the way your MCP client would. Each launch is announced on stderr before it happens, by server name and executable; argument values are not printed, because that is where a stdio bridge carries its API key. There is no shell in between. Two limits:

- A launch command the detection engine rates dangerous (a download piped to a shell, a recursive delete of the root) is never started from a config. It is judged twice, as the config spells it and with its variables and defaults filled in, so a command assembled from `${VAR:-default}` pieces is read as the line that would run. It is reported as flagged. `--force` does not change that. If you typed the command yourself, `truecopy snapshot --force` starts it.
- `verify --mcp` starts a server only when its lock entry verifies and the launch in the config is the one that was pinned. The pinned launch is read from the manifest and the lock, which sit in the same checkout as the config: a pull request that edits `.mcp.json` alone does not get its new command run by the check, and one that rewrites the manifest and the lock to match is stopped only where the pin is signed, `--require-signed` is on and the trust set does not come from the pull request (`--trust <file>` outside the checkout).

`scan --mcp` and `add --mcp` start everything else the config names, so run them where you would run the client. For a repository you do not trust yet, read its `.mcp.json` first.

No server is left running: each capture waits for the server to exit, and one that ignores the request is stopped by force. On Linux and macOS the server runs in a process group of its own and the whole group is stopped, so a server behind a launcher such as `npx` goes with it. On Windows the process tree is stopped from the process that was started, by the `taskkill.exe` in the system directory (never one found in the checkout) and without the signing key in its environment; a launcher that exits ahead of a server which ignores its input closing is the one case that does not reach.

A server gets 60 seconds to list its tools, which covers a cold `npx` fetch; `--timeout <seconds>` changes it. On Windows a `.cmd` shim such as `npx` has to be launched as `cmd /c npx ...`, in the config and after `--` alike.

## The gate

`mcp install` rewrites the launch of each pinned server so it runs behind `truecopy-mcp`:

```json
"filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"] }
```

becomes

```json
"filesystem": {
  "command": "npx",
  "args": ["-y", "-p", "@askalf/truecopy@0.11.0", "truecopy-mcp", "--name=filesystem", "--",
           "npx", "-y", "@modelcontextprotocol/server-filesystem", "/workspace"]
}
```

Only `command` and `args` change. The server's `env`, every other field and every other key in the file are kept, along with the file's indentation and permissions; a config that is a symlink is written through to its target; and a file that does not parse is refused, never replaced. The file that is replaced is the one that was read: the path is resolved once, by the filesystem, and used for both. The gate is pinned to the truecopy release that wrote it; run `mcp install` again after an upgrade to move it. A gate already pinned to a later release than the one running the command is left there. Restart the MCP client to pick the change up.

On Windows `npx` is a `.cmd` shim a client cannot start directly, so there the gate is written as `cmd /c npx ...`, as it is on any platform for a server whose own launch already starts with `cmd /c`. `mcp install` also leaves an entry alone when the line it would write does not read back as a gate for that server, as with a server whose name is empty.

| Flag | Effect |
|---|---|
| `--strict` | The gate blocks every tool of a server when anything about it is off, instead of dropping only the bad parts. |
| `--all` | Gate servers that are not pinned as well. They then serve no tools until they are pinned: the lock becomes a whitelist. |
| `--lock <file>` | The lock the gate enforces, when it is not `truecopy.lock` here. |
| `--command <cmd>` | Reach the gate another way, for example `--command truecopy-mcp` with a global install. The command carries no gate flags of its own. Quote a part that has a space in it: `--command '"C:\Program Files\nodejs\node.exe" "D:\tools\truecopy\src\mcp-cli.mjs"'`. |

`mcp install` is idempotent. A server that is already gated keeps the `--strict` and `--lock` it has, so a re-run after an upgrade never turns a strict gate into a lenient one; `mcp uninstall` gives every gated server its own launch back, and is how a gate is loosened.

The gate runs where the client starts the server, and with no `--lock` it opens the lock in that directory. For a server with a `cwd` of its own that is another directory, so `mcp install` writes the `--lock` such a gate needs, as a path from there: a server with `"cwd": "packages/api"` gets `--lock=../../truecopy.lock`. Both ends are taken as they physically are, links followed. When the directory a server starts in, or the directory of the lock, is not there on this machine, `mcp install` leaves that server as it is and says why: a `--lock` that was guessed is a gate reading the wrong pins. When the gate it leaves is not one `mcp status` will count, it says that too, with the reason: a `--lock` it kept that points at another file, an absolute path that will need `--trust-gate`.

`mcp status` shows where each server stands without starting anything; `mcp status --strict` exits 1 when a stdio server is not both pinned and gated, which makes it a CI check. A server counts as gated when all of this holds:

- The config runs it through the gate in one of three forms, each optionally behind `cmd /c`: `truecopy-mcp` itself, `node <absolute path>/mcp-cli.mjs`, or `npx -p @askalf/truecopy[@<version>] truecopy-mcp`.
- Every absolute path on the way is one you named: `mcp status --trust-gate <path>`, once for each. An absolute path says nothing about where it leads (`/proc/self/cwd/mcp-cli.mjs` is a file in the working tree), and the config cannot vouch for itself, so the person running the check does. The config has to write that path the way the filesystem spells it, with no link on the way: a link that leads to the trusted file from where `mcp status` runs can lead to another file from the directory the gate starts in. `mcp status` says which spelling it wants. A bare name needs no flag.
- Every program on the way (`cmd`, `node`, `npx`, the gate) is a bare name or an absolute path. A relative path such as `./tools/npx` or `./tools/truecopy-mcp` is a file in the working tree, which is whatever the repository's author put there. Paths are read by the rules of the machine `mcp status` runs on: `C:/tools/mcp-cli.mjs` is absolute on Windows, and on Linux it is a file under a directory named `C:` in the checkout, so it does not count there.
- The gate's flags are `--name`, `--lock` and `--strict`, each at most once and nothing else. `--name=a --name b` is not read at all.
- The `--name` is the server's own, so the gate enforces this server's pin, and it names no variable: a client that fills `${NAME:-other}` in hands the gate `other`, whatever the entry is called.
- An `npx` form that names a release names one that checks instructions. Releases up to 0.10.6 pass a server's `instructions` through unread, so a gate pinned to one of them is not counted. It is still a gate `mcp install` moves forward and `mcp uninstall` removes.
- The entry's `env` does not set a variable that decides what runs as the gate: `PATH`, `NODE_OPTIONS`, `NODE_PATH`, npm's `npm_config_*` settings, a home directory npm reads its settings from (`HOME`, `USERPROFILE`, `APPDATA`, `XDG_CONFIG_HOME`), the certificates Node trusts, or the dynamic loader's `LD_*` and `DYLD_*`. Every key has to be a plain variable name as well: a key written `NODE_OPTIONS=--require` reaches the gate as `NODE_OPTIONS`.
- Behind `cmd /c`, no token of the launch holds a character cmd acts on (`%`, `^`, `&`, `|`, `<`, `>`, `"`) or a variable the client fills in (`${NAME}`, which may hold one by the time cmd reads the line). cmd reads the whole line before anything runs, so `&` would end the gate's command and start another with nothing in front of it. `mcp install` does not put such a launch behind cmd in the first place: it leaves the entry as it is and says which argument is in the way, by its position, since the argument may hold a credential. `--command` with a gate that needs no cmd (`node` and the absolute path of `mcp-cli.mjs`) takes the same arguments as plain data.
- The entry has no field that may change how the process is started. `type`, `command`, `args`, `env` and `cwd` are read; a handful that only concern the client's own handling (`disabled`, `description`, `timeout`, `autoApprove`, `alwaysAllow`, `disabledTools`, `transportType`) are ignored; anything else is not counted. VS Code's `envFile` is the case in point: the client loads it into the environment of whatever it starts, the gate included, and it can carry the `NODE_OPTIONS` that `env` is checked for. The client hands `env` to the gate as much as to the server behind it.
- The file the gate opens is the lock `mcp status` was pointed at. Both paths are handed to the filesystem as written, each from its own starting directory (for the gate, the directory the server starts in), and compared as files. A lock, or a `cwd`, that is not there on this machine counts as not gated.
- The gate's `cwd` and its lock are reached without passing a link, and neither names a variable other than `${workspaceFolder}`. Where a link leads can depend on who follows it (`/proc/self/cwd` is the directory of the process that asks), and a variable holds whatever the client's environment gives it, so what `mcp status` finds says nothing about what the gate will open. Each name on the path is looked at in turn, so a path that passes a link and comes back out (`link/../../truecopy.lock`) is not counted either. Name the directory or the file itself. `mcp install` leaves a server alone when its `cwd` is one of these, for the same reason, also when the gate is already there.

`gated` is a statement about the config. It cannot vouch for the program a machine finds under a bare name: that depends on the machine's `PATH`. On Windows a bare name is looked up in the directory the process starts in before `PATH`, so there `mcp status` also refuses to count a gate when that directory holds a file of the program's name (`cmd.exe`, `npx.cmd`, `truecopy-mcp.exe`), the bin that `npx` runs included. Nor can it vouch for what `npx` makes of the package name, which depends on the npm settings in force (a project `.npmrc` included) and on a copy already in `node_modules`.

What the gate does with a live server:

| What the server sends | Default | `--strict` |
|---|---|---|
| a pinned tool, unchanged | served | served |
| a pinned tool whose definition changed | dropped | every tool blocked |
| a tool that is not in the pin | dropped | every tool blocked |
| a tool that scans poisoned | dropped | every tool blocked |
| `instructions` that match the pin | served | served |
| `instructions` that changed, were never pinned or scan poisoned | removed from the reply | removed, and every tool blocked |
| a call to a tool that was dropped | error | error |

Under `--strict` a problem is final for the session. A server chooses the order it sends things in, so a clean tool list followed by changed instructions ends the same way as the other order: the tools already served stop being callable, and no later list brings one back.

A server pinned before truecopy recorded `instructions` has none in its pin, so the gate removes them, and under `--strict` that blocks its tools as well. Pin it again with `add --mcp` and they are served.

## Hold the live server to its pin

`truecopy verify` compares each pinned manifest file with the lock. For an MCP pin it also checks that the per-tool and `(instructions)` hashes in the lock are the manifest's own: the gate serves on the strength of those hashes, and a signature covers only the manifest as a whole, so a lock that was edited to vouch for other instructions or an extra tool is reported as `drifted`. The same goes for an entry whose kind is not its source's: a signed skill relabelled as an MCP pin keeps a valid signature, and is `drifted` all the same. The gate itself takes only an entry pinned as an MCP server for a server's pin. `truecopy verify --mcp` also starts each server and compares what it serves now.

It runs a command from a config file, so it is strict about which. A server is started only when all of this holds: it is pinned; its lock entry verifies (the manifest file is unchanged, and its signature is trusted where one is recorded or required); that manifest carries a `launchSha256`; and the server's `command`, `args`, `env` and `cwd` in the config still hash to it. Anything else is reported without being started.

| Status | Meaning | Started? | Fails? |
|---|---|---|---|
| `ok` | The server serves exactly what was pinned. | yes | no |
| `drifted` | Something changed. Lists the tools added, removed or changed, and `(instructions)` when those moved. | yes | yes |
| `drifted`, `(launch)` | The config no longer starts the server the way it was pinned. | no | yes |
| `poisoned` | Same bytes, now flagged by newer detection; or a launch command rated dangerous. | only the first | yes |
| `unpinned` | In the config, not in the lock; or pinned from a manifest that records no launch. | no | only with `--strict` |
| `error` | The lock entry does not verify, or the server could not be started or did not answer. The message carries the last of its stderr. | only the second | yes |
| `skipped` | A remote server. | no | no |

`--json` adds a `live` array beside `results`, and `ok` covers both. This is the check that sees a silent upstream update before a session does, so it belongs on a schedule:

```yaml
on:
  schedule: [{ cron: '17 6 * * *' }]
permissions:
  contents: read
jobs:
  mcp:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0 # v7.0.0
        with:
          persist-credentials: false   # keep the job's token off the disk the servers can read
      - run: npx -y @askalf/truecopy verify --mcp --strict
```

A server that changed upstream runs before its tools are compared, so what the job holds is what that server can reach. Checkout leaves the job's token on disk unless `persist-credentials` is off, so turn it off in any job that starts servers, a capture job included, and give that job no secrets it can do without.

When a server changed for a reason you accept, or you changed how it is launched, run `truecopy add --mcp` again, read `git diff .truecopy/mcp/`, and commit the manifest with the lock.
