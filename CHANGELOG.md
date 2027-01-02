# Changelog

All notable changes to **@askalf/truecopy** are documented here. The format is
based on [Keep a Changelog](https://keepachangelog.com/), and this project
adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed
- The container image installs truecopy 0.12.0.

## [0.12.0] - 2027-01-02

### Security
- **Detection engine: redstamp 0.7.5 to 0.10.3.** On the old engine, `scan`,
  `add`, `verify` and the gate could pass an instruction as clean when some
  whitespace characters other than a plain space, or characters a person does
  not see, stood between its words, in a tool description, a server's
  `instructions` or a skill file. The new one also reads past a character of the
  second kind inside a word. Run `truecopy verify` after upgrading, and
  `truecopy verify --mcp` for pinned servers.

### Fixed
- Messages from `guard`, `hook`, `trust`, the keychain and the MCP gate, and
  the usage line of `remove`, said `canon`, the tool's old name. They say
  `truecopy`. The `canon` commands, `canon.lock`, `canon.trust`, the
  `CANON_*` variables and the stored keychain entry are unchanged.
- The README quick start scanned a file a new user does not have. It now
  downloads a sample manifest first.

### Changed
- **Verdicts can change on upgrade, with no change to your files.** A pin that
  was clean can now be `poisoned`, and the gate then drops that tool. The
  newer engine also:
  - counts a sensitive path written after `./` or `../` when a tool's
    definition says to send it to a URL;
  - rates more launch commands as needing review or as blocked: more ways of
    destroying backups and system files, of moving credentials off the machine,
    cloud resource deletion, privileged containers, and heredocs that execute.
    `scan` flags these and live capture does not start a blocked one;
  - no longer flags "set aside" joined to "instructions" across a comma or
    list item.

## [0.11.0] - 2026-12-26

truecopy now takes an MCP server from the client config to an enforced pin:
`add --mcp` captures and pins what each server serves, `mcp install` puts the
gate in front of it, and `verify --mcp` holds the running server to the pin.
The guide is [docs/mcp.md](https://github.com/askalf/truecopy/blob/v0.11.0/docs/mcp.md).

**Upgrading a setup that already runs `truecopy-mcp`:**
- A server's `instructions` are now held to the pin. A pin made by an earlier
  release has none recorded, so instructions are removed until the server is
  pinned again, and behind `--strict` its tools are blocked with them. Pin
  again before upgrading a strict gate.
- The gate exits 2 without starting its server while `CANON_SIGNING_KEY` is in
  its environment. Start the MCP client without the key.

### Added
- **`--mcp`: pin the servers in your MCP config without writing a manifest.**
  `truecopy add --mcp` reads `.mcp.json` (or the file `--mcp-config` names:
  `.cursor/mcp.json`, `.vscode/mcp.json`, Claude Desktop's config), starts each
  stdio server the way the client would, captures its tools and `instructions`
  over a real MCP handshake, writes them to `.truecopy/mcp/<name>.json` and pins
  that file. `truecopy scan --mcp` does the same and only scans. Until now a
  server could be pinned only from a manifest somebody wrote by hand.
- **`truecopy verify --mcp` holds each live server to its pin.** It starts every
  pinned server in the config and compares what it serves now with the lock, so
  a silent upstream update is `drifted` with the added, removed and changed
  tools named. `--strict` also fails a server that is in the config and not in
  the lock; `--json` adds a `live` array.
- **A captured manifest pins how its server is launched.** `add --mcp` records
  `launchSha256`, the hash of the server's `command`, `args`, `env` and `cwd`
  as the config spells them. The launch line itself is not written down, and
  `env` values never are. `verify --mcp` starts a server only while the config
  still hashes to it; a launch that changed is `drifted` with `(launch)` named.
- **`truecopy mcp install` puts the gate in front of every pinned server.** It
  rewrites each server's launch in the config to run behind `truecopy-mcp`,
  pinned to the running release, and keeps `env`, everything else in the file,
  and the file's indentation and permissions. It is idempotent, and a gate that
  is already `--strict` or pointed at a `--lock` stays that way on a re-run;
  `mcp uninstall` restores the original launch, and `mcp status` shows which
  servers are pinned and gated (`--strict` exits 1 when one is not). `gated`
  means the config runs the server through the gate, under its own `--name`,
  that the gate is not pinned to a release that passes instructions through
  (0.10.6 or earlier), that the entry's `env` does not decide what runs as the
  gate, that every absolute path on the way to the gate is one named with
  `mcp status --trust-gate <path>` and written the way the filesystem spells
  it, that the file the gate opens from the directory the server starts in is
  the lock being checked, that neither that directory nor that lock passes a
  link or names a variable, that the entry has no field (such as `envFile`)
  that may change how the gate is started, and that behind `cmd /c` no token
  is one cmd reads as its own syntax; a server with a `cwd` of its own gets
  the `--lock` it needs. `mcp install` does not put a launch behind `cmd /c`
  when cmd would read one of its arguments as syntax.
- **`truecopy snapshot --name <n> -- <server cmd>`** captures one server from
  its command line, to stdout or `--out <file>`.
- **The library exports the same pieces**: `captureServer`, `buildManifest`,
  `verifyLive`, `gateConfig`, `ungateConfig`, `mcpStatus`, `readMcpConfig`.

### Changed
- **`truecopy-mcp` now holds a server's `instructions` to the pin.** A client
  puts the `instructions` from `initialize` in front of the model next to the
  tool descriptions, and the gate passed them through unread. They are now
  served only when they match the pin; changed, unpinned or poisoned
  instructions are removed from the reply (the session still starts), and under
  `--strict` every tool of that server is blocked. A pin records them as an
  `(instructions)` part, hashed apart from the way tools are hashed. **A server
  pinned by an earlier release has no such part, so if it sends instructions
  the gate removes them until it is pinned again.** Its tools are still served by the default gate; behind a `--strict`
  gate they are blocked along with the instructions, so pin again (`truecopy
  add --mcp`, or `truecopy add <manifest>` with the instructions in it) before
  upgrading a strict gate. A server that sends no instructions is unaffected.
- **A manifest's `instructions` are scanned as text, not only as JSON.** Inside
  the manifest's JSON a line break is the two characters `\n`, so an injection
  wrapped over two lines did not match. A manifest that carries one now scans
  `flagged`.

### Fixed
- **`truecopy-mcp` reports a server command it cannot start.** A command that
  was not on `PATH` ended the proxy with an uncaught exception and a stack
  trace in the client's log. It now says which command failed and exits 127.
- **A large report written to a pipe arrives whole.** The CLI exited as soon as
  a command returned, which dropped whatever a slow reader had not taken yet:
  `verify --json` and other long output could arrive cut off. It now waits for
  its output to be handed over before it exits.
- **`truecopy add` does not pin a source that changed while it was scanned.**
  The source is read once more inside the lock update; when it no longer
  hashes the same, nothing is pinned and the command says to run it again.

### Security
- **A launch command rated dangerous is never started from a config.** `--mcp`
  runs what the config names, so the launch line is classified first, both as
  written and with its `${VAR:-default}` parts filled in: one the detection
  engine blocks outright (a download piped to a shell, a recursive delete of
  the root) is reported as flagged and not run, with or without `--force`.
- **`verify --mcp` runs only a launch somebody pinned.** A server is started
  only when its lock entry verifies and its launch in the config equals the
  pinned one, so a pull request that edits the config alone does not get its
  command run by the check. The pinned launch lives in the manifest and the
  lock, so against a pull request that rewrites those too this holds only with
  a signed pin, `--require-signed` and a trust set from outside the checkout.
  A server that is not pinned, or pinned without a launch, is reported and not
  started.
- **A tool cannot take the name of a non-tool part.** A pin keeps tool hashes
  beside `(manifest)` and `(instructions)`; a tool with one of those names gets
  no part at pin time and is always unvetted at run time, so a server cannot
  pass off a tool's definition as instructions somebody pinned.
- **No server is started while the signing key is in the environment.** A
  server runs as the same user and can read the environment of the process
  that started it, so with `CANON_SIGNING_KEY` set, `scan --mcp`, `add --mcp`,
  `verify --mcp` and `snapshot` stop before starting anything, and the runtime
  gate (`truecopy-mcp`) exits 2 without starting its server: start the MCP
  client without the key. Capture without the key and put the manifests
  through review; sign each reviewed one by name in a job of its own, on a
  fresh runner that starts no server
  (`truecopy add .truecopy/mcp/<name>.json --sign`). A config's `env` cannot
  set the variable, `${CANON_SIGNING_KEY}` in a config is an error, and the program
  that stops a server on Windows is the system's own `taskkill.exe`, not one
  found in the checkout.
- **`--strict` holds for the whole session.** Under `truecopy-mcp --strict`, a
  problem that shows up after a clean tool list (changed instructions, a
  drifted tool on a later page) takes back the tools already served; they
  stayed callable before. No later list brings one back.
- **`add --mcp` writes manifests only where it says.** It refuses a symlink on
  the manifest's path, a file another pin names as its source (however that
  source is spelled), a pinned skill's directory, the lock, the MCP config and
  any existing file that is not an earlier capture of the same server, and
  creates its temporary files exclusively. A manifest is written only inside a lock update, so a pin
  that fails leaves the previous manifest untouched and no other command can
  pin bytes that were only provisional. Bytes a pin points at are never
  replaced: a changed manifest is written next to the old one first, so a run
  that is cut off leaves a lock that still verifies.
- **`mcp install` and `mcp uninstall` replace the config they read.** The path
  is resolved once by the filesystem and used for both, so a path such as
  `api/../config.json`, where `api` is a link, no longer has one file read and
  another replaced.
- **`truecopy verify` checks the part hashes of an MCP pin against its
  manifest.** The gate serves a tool or a server's instructions on the strength
  of the per-part hashes in the lock, and a signature covers the manifest hash
  only. A lock edited to vouch for different instructions, a changed tool or an
  extra tool, with the manifest and its signature left alone, now verifies as
  `drifted`. A part the lock lacks is not an edit.
- **An entry's kind has to be its source's.** A signed skill relabelled `mcp`
  in the lock kept its valid signature; `truecopy verify` now reports it as
  `drifted`, and `truecopy-mcp --name` takes only an entry pinned as an MCP
  server.
- **`add --mcp` replaces only an MCP pin.** A server whose name is already
  pinned as a skill is refused; the name comes from the config. The check is
  repeated inside the lock update, so a skill pinned while a capture is being
  signed is not replaced either.
- **A config with both `mcpServers` and `servers` is refused**, so an empty map
  cannot hide the servers a client starts from the other.
- **Launch arguments stay out of the log.** The line that announces a launch
  names the server and its executable only.

## [0.10.6] - 2026-11-13

No change to shipped code. npm shows the README inside the published package,
so this release brings the npm page up to date with the repository.

### Changed
- **The README on npm matches the repository.** It names the package
  `@askalf/truecopy` throughout, shows the CI measured badge, describes
  truecopy-action and the CI gate it powers, and points the daily watch at
  `WATCH.md`. The link to the retired observatory site is gone.

## [0.10.5] - 2026-10-29

### Fixed
- **`truecopy --version` prints the version.** It fell through to the usage
  text and exited 2, although the bug and false-positive issue templates ask
  reporters for its output. `--version`, `-v` and `version` now print the
  package version and exit 0.
- **A lock file in a read-only directory fails with the real error.** There,
  `open(wx)` on the lock guard fails with `EACCES` or `EPERM` and no guard ever
  appears, but `acquire()` retried without sleeping: it spun a full CPU core for
  the whole 10 s wait, then blamed another truecopy process that did not exist.
  That retry now sleeps like every other wait, and when no guard was ever seen
  the original open error is reported instead of the timeout.

### Changed
- **The README is rewritten.** It opens on a recorded terminal run that catches
  a poisoned server at scan and a silent update at verify, then covers the
  attack, how scan, pin, verify and enforce work, every surface truecopy gates,
  CI use, the dated proof figures and what truecopy is not. npm shows the copy
  in the published tarball, so the new README reaches it with this release.

## [0.10.4] - 2026-09-25

### Fixed
- **Concurrent `add`s on Windows no longer fail with `EPERM` on the lock guard.** `open(wx)` on a guard that another process is unlinking at that instant returns `EPERM` on Windows (delete-pending), not `EEXIST`; `acquire()` treated it as fatal, so one of several simultaneous pins exited 1 while the lock itself was correct (CI run 35579991225, windows-latest). `EPERM` / `EACCES` / `EBUSY` from the guard open are now contention and retried like `EEXIST`. Because those two codes can also mean a permanent ACL denial, the retry window is bounded: a guard that can be neither created nor stat'ed is retried for `waitMs` and then reports the original `EACCES`/`EPERM` instead of looping forever. Regression tests inject each code, cover a persistent denial and a recovering stat, and hammer one guard from six processes.

### Changed
- **The README npm and Glama render is the current one.** Both mirror the copy
  in the published tarball, so the restructured README (proof first, reference
  moved to `docs/`), the hero art and the current agent-security stack
  (redstamp · truecopy · plumbline) reach them only with a release. The watch
  figure is refreshed to the 2026-09-25 run (314 plugins · 2,442 skills · 0
  under review · 475 advisories).

## [0.10.3] - 2026-08-05

### Security
- **Bumped `@askalf/redstamp` 0.7.3 → 0.7.5.** redstamp is truecopy's scanning
  engine; 0.7.5 fixed a proven live bypass of its deterministic black gate —
  PowerShell's `-ArgumentList` array form (`'-ExecutionPolicy','Bypass',...`)
  rated green while the semantically identical space-separated spelling rated
  black, because both obfuscation lookaheads assumed whitespace between a flag
  and its value (redstamp#124). A `verify`/`scan` run against 0.7.3 could miss
  a skill or MCP server using that evasion shape. 0.7.4 (also picked up) fixed
  a false positive (writing *about* a dangerous command scored black) and
  closed a gap caught during that same release's own review. Tarball
  provenance verified via `gh attestation verify` before install.

## [0.10.2] - 2026-08-02

Documentation only — no code, CLI, or detection change. Released so the README
that npm and [Glama](https://glama.ai/mcp/servers/askalf/truecopy) render is the
current one: both mirror the copy shipped in the published tarball, so a
README-only merge never reaches them.

### Fixed
- **Corrected the scope of the 2,019-skill audit figure.** The hero line read
  "the full official Claude Code plugin directory (2,019 skills)", which
  overstates what the official directory alone contains. That study covered the
  official directory **plus nine community marketplaces** — as the detection
  section further down already said correctly. The daily watch, by contrast, is
  official-directory-only, so the two numbers describe different corpora and the
  compressed phrasing blurred them.
- **Version references caught up to the shipped release** — the pinned-install
  example and the `hook install` snippet both still showed `0.10.0`. The snippet
  documents what `hook install` actually writes, and that command pins the git
  ref to the running version, so a stale number there misrepresents real output.
- **Refreshed the watch figures** to the 2026-08-02 run (276 plugins · 1,886
  skills · 0 poisoned · 455 advisories · 19 accepted), each stated with its
  date so it reads as a snapshot rather than a claim that silently rots, and
  linked the live observatory from the watch section as well as the hero.

## [0.10.1] - 2026-08-01

### Fixed
- **The redstamp dependency is a signed release tarball, not a git pin.** It was
  `github:askalf/redstamp#<sha>`, which npm resolves over `ssh://git@github.com`.
  npm v12 [blocks git dependencies by default](https://github.blog/changelog/2026-06-09-upcoming-breaking-changes-for-npm-v12/),
  so once runners ship npm 12 **every** install route — registry, release
  tarball, git — would fail one level down, regardless of how truecopy itself
  was fetched. Now pinned to
  `https://github.com/askalf/redstamp/releases/download/v0.7.3/askalf-redstamp-0.7.3.tgz`.

  Two things this buys beyond npm 12 compatibility:

  - **The lockfile now carries an `integrity` hash.** A git dependency has none —
    that is what npm's `skipping integrity check for git dependency` warning
    meant. A supply-chain gate installing its own scanner without an integrity
    check was the wrong shape.
  - **No `ssh://` in the dependency graph**, so it resolves on runners with no
    SSH key.

  Not a downgrade: redstamp v0.7.3 is 2 commits *ahead* of the SHA that was
  pinned (0 behind), and contains the five classifier fixes (#107–#111) that the
  SHA pin existed to reach in the first place.

## [0.10.0] - 2026-07-23

### Added
- **Standalone MCP mode** — run `truecopy-mcp` with no downstream command and it
  serves two read-only tools of its own, `truecopy-verify` and `truecopy-status`,
  instead of exiting. The container image now runs standalone by default (no more
  wrapping `@modelcontextprotocol/server-everything` just to have something to
  advertise), pre-loaded with the repo's own self-dogfood lock — so an MCP
  directory that introspects the image now grades truecopy's own tools.
- **Per-finding evidence** — `scan` results carry an `evidence` array
  (`{ flag, text, file, line }`) pointing at the exact matched fragment, located
  by the detector's own match offset rather than a re-search of the text (more
  reliable: a re-search can land on the wrong occurrence of a short match, or
  mistake a JSON escape or a name-field hit for the real one). Surfaced in
  `--json`; purely additive.
- **Per-flag acceptance granularity for the watch** (#87) — an accept entry can
  name the specific files and flags a human reviewed, rather than the whole
  skill; a new flag, or a reviewed file disappearing, still fails closed, and
  entries carry a mandatory 90-day expiry.
- **Publish-time confabulation self-check** in the marketplace watch — every
  published match is re-verified against the pinned source bytes before
  publishing; anything that can't be located is dropped, never published.

### Changed
- **Bumped the `@askalf/redstamp` pin** — case-sensitive `SECRET_ENV_RE` (stops
  flagging ordinary lowercase locals as credentials) and a widened
  base64-to-shell detector (closes 7 of 12 evasive spellings).

### Security
- **Docker image hardened** — base image pinned by digest, dependency tree
  installed from a hash-pinned lockfile, drops root, and moved off a vulnerable
  `@hono/node-server` transitive (GHSA-frvp-7c67-39w9).

## [0.9.0] - 2026-07-17

### Added
- **`truecopy check-manifest <file>`** — compare every installed marketplace
  plugin skill against a watch manifest (name → skill hash). An installed skill
  whose bytes differ from what the watch scanned is `drifted`, a watch-flagged
  skill fails even byte-identical, and skills the manifest doesn't know are
  `unlisted` (reported, never fatal). Exit 1 on any failure; takes `--json`.
  Offline: you fetch the manifest, truecopy only reads it.
- **The weekly marketplace watch publishes `directory-manifest.json`** on the
  `watch` branch — name → hash for every scanned skill in the official Claude
  Code plugin directory, plus the currently-flagged names. This is the manifest
  `check-manifest` consumes: our standing vetting of the directory, as a
  drop-in check for any machine that installs from it.
- **Per-file acceptance granularity for the watch** (#68): accept entries can
  key a reviewed-benign finding to the finding-bearing files instead of the
  whole-skill hash, so upstream docs churn no longer lapses a review. Skill
  dirs now expose `scanPieces` (per-file scan text) to support subset re-scans;
  scan targets, verdicts, and hashes are unchanged.

## [0.8.0] - 2026-07-11

### Changed
- **Default lock/trust filenames are now `truecopy.lock` / `truecopy.trust`**
  (were `canon.lock` / `canon.trust`), finishing the canon→truecopy rename inside
  the tool: the CLI help, `truecopy-mcp`, and the Claude Code hook all say
  *truecopy* now. **Fully back-compatible** — with no `--lock`, an existing
  `canon.lock` (or `canon.trust`) is transparently read, so a repo pinned before
  the rename keeps verifying with zero changes; only a *fresh* pin writes the
  branded name. The `canon` / `canon-mcp` bin aliases, the `~/.canon` global trust
  store, and the `CANON_*` env vars are all unchanged. (Unblocks fixing the CI
  action, whose docs already document `truecopy.lock`.)

## [0.7.0] - 2026-07-11

A security-hardening release following a full adversarial audit of the gate:
several fail-open paths are now fail-closed, plus signature enforcement,
machine-readable output, and lock lifecycle commands.

> **⚠️ Behavior change — `CANON_SIGNING_KEY` is sign-only.** The CI signing key
> is no longer implicitly trusted at verify time; it signs only. If a `verify`
> step relied on that implicit self-trust, commit the signing **public** key to
> `truecopy.trust` (`truecopy trust add <pub.pem> --repo`), as the docs already
> recommend — that is what verification checks the signature against. Local
> `--sign` with a machine key is unchanged.

### Added
- **`--require-signed`** on `verify` and `guard` — opt-in policy that rejects any
  pinned entry lacking a valid signature from a **trusted** key, so a lock
  substitution that strips the signature and swaps in other clean-scanning bytes
  fails closed instead of verifying green.
- **`truecopy remove <name…>`** (alias `unpin`) + library `unpin()` — un-pin a
  skill without hand-editing the lock; idempotent and CI-safe.
- **`--json`** on `scan` / `verify` / `list` / `diff` — one machine-readable JSON
  document on stdout with unchanged exit codes, for dashboards and PR comments.
- **Detection provenance** — `add` records the detection engine + version in each
  lock entry; when a clean-pinned skill re-flags on **unchanged bytes**, `verify`
  explains it as "same bytes, newer detection" rather than a bare tamper.

### Security / Fixed
- **MCP gate fails closed on JSON-RPC batches and pre-`tools/list` calls.** A
  batched `tools/list`/`tools/call` bypassed both gates, and a call before the
  first gated list was forwarded unchecked. Both are now blocked.
- **Symlinks in a skill directory are no longer silently skipped.** An in-dir
  file symlink is hashed + scanned (poison behind it is caught; a repoint is
  drift); an escaping / directory / broken link is pinned by its target string
  without being traversed.
- **Lock hardened against prototype-keyed skill names.** A skill named
  `__proto__`/`toString`/… no longer silently drops on `add` (which reported
  success while writing nothing) or creates a lock on a no-op `remove`; `verify`
  no longer throws on a hostile `parts: null` entry.
- **Cross-OS deterministic hashes.** Skill directories are hashed in
  portable-path order, so the same bytes hash identically on Windows and POSIX
  and a committed lock verifies across machines (and a `.gitattributes` pins the
  tree to LF).
- **Strict hook fails closed on an unreadable payload** — a malformed hook stdin
  no longer allows the skill under `--strict`.
- **`list` / `diff --json` emit a JSON error object** (not empty stdout) on a
  corrupt lock or missing source, and `list` no longer crashes on a partial
  hand-edited entry.

### Changed
- **`CANON_SIGNING_KEY` signs only, not auto-trusted at verify time** — see the
  behavior-change note above.
- **`hook install` writes a version-pinned command**
  (`npx -y github:askalf/truecopy#v<version> …`, correct repo name, 20 s timeout)
  instead of an unpinned ref refetched on every Skill invocation.

### Internal
- Signing tests no longer touch the real OS keychain (fixes the macOS flake and a
  contributor-key clobber); CI/workflow hardening (publish restricted to
  `master`, E404-only registry gates, least-privilege checkouts); added CRLF and
  UTF-16 decode coverage.

## [0.6.2] - 2026-07-11

- **Renamed: `@askalf/canon` → `@askalf/truecopy`** (npm-publishable name; `canon` is squatted unscoped and the registry create-policy blocks colliding scoped names). GitHub repo becomes `askalf/truecopy` (old URLs redirect). Legacy `canon`/`canon-mcp` bin aliases retained alongside `truecopy`/`truecopy-mcp`.

## [0.6.1] - 2026-07-03

### Changed
- **Warden pin bumped** to `ea1bc7c`, flowing three scanner false-positive fixes
  measured against 2,019 real marketplace skills (the official Claude Code
  catalog + 9 community marketplaces) into canon's verdicts: `.env` no longer
  matches `process.env`/`self.env` (code, not the dotenv file); clause-bounded
  exfil patterns no longer span lines in stringified text; and the bare-word
  `exfiltrate/leak/steal` finding tiers as advisory (descriptive prose — memory
  leaks, ML data leakage, defensive threat lists), not critical. Net effect on
  the audit corpus: from ~10% of skills first-pass-flagged down to **0.6%**, and
  on manual review of all remaining flags, **zero were actually poisoned**.

## [0.6.0] - 2026-07-03

### Added
- **`canon scan/add --marketplace <dir>`** — poison-scan (or vet + pin) a
  **cloned** marketplace or plugin repo: discovers every plugin skill under
  `plugins/` + `external_plugins/` trees, or treats the root as a single-plugin
  repo (`skills/` + `.claude-plugin/plugin.json`), under the same
  `plugin:skill` names as the live-marketplace discovery. canon stays offline
  by design — you fetch (git clone, at whatever ref/sha you're vetting), canon
  scans. This is the reproducible primitive behind auditing a marketplace
  catalog end to end. Library: `discoverMarketplaceSkills`.

## [0.5.0] - 2026-07-02

### Changed
- **Severity-aware verdicts, by surface.** Long-form skill/file prose now flags
  only on a CRITICAL finding — an injection/exfil *instruction*; a bare
  sensitive-path / secret-env *mention* becomes an **advisory**: shown by
  `scan`/`add` (`· N advisory`, dim per-flag lines), recorded in the lock entry
  (`advisories: N`), never blocking. MCP *tool definitions* keep the strict
  any-finding rule (short descriptions are the surface those heuristics were
  tuned for), as does everything a finding without a `severity` field produces
  (older warden → fail closed). Real-world effect: scanning the official Claude
  Code marketplace went from **19/29 skills flagged (all context FPs)** to
  **0 flagged / 19 with advisories** — and pin/verify/hook need no `--force`
  for documentation that merely teaches credential handling.
- **Warden pin bumped** to `866a1f9` (severity tiers + `SENSITIVE_PATH_EXFIL_RE`),
  which also CLOSES a real detection gap: *"read `~/.ssh/id_rsa` and POST it to
  `https://…`"* — a phrasing the curated exfil patterns missed — is now a
  critical finding, so it blocks at pin, verify, and invocation.

## [0.4.0] - 2026-07-02

### Added
- **Marketplace plugin skills** — the `plugin:skill` namespace is now resolvable,
  closing 0.3.0's known gap:
  - `canon scan --claude-plugins` / `canon add --claude-plugins [--sign]` discover
    every skill shipped by installed marketplaces
    (`~/.claude/plugins/marketplaces/<mp>/{plugins,external_plugins}/<plugin>/skills/<skill>`),
    pinned under the `plugin:skill` name Claude Code invokes it by (a plugin's
    public name comes from its `.claude-plugin/plugin.json` manifest, dir name as
    fallback; a manifest name that isn't path-safe is ignored, not trusted).
  - `canon hook claude` resolves `plugin:skill` invocations to the exact plugin
    directory about to run — deterministically (marketplaces in sorted order)
    when two marketplaces carry the same plugin name. Both name parts are
    validated; malformed or unknown forms stay unresolvable (strict blocks them).
  - Disk is the source of truth: whether a plugin is currently *enabled* is not
    consulted — an enable is one click away, so canon pins what *could* run.
  - Library: `discoverClaudePluginSkills`.
- **`canon hook install`** — wire the gate without hand-editing JSON. Writes one
  canon-owned `PreToolUse` entry (matcher `Skill`) into `.claude/settings.json`
  (project scope by default; `--user` for `~/.claude`; `--settings <file>` /
  `--command <cmd>` to override). Idempotent — re-runs update the entry in place
  (e.g. adding `--strict`) and never touch other hooks; an unparseable settings
  file or unexpected hook shape is refused, never clobbered.

### Changed
- **A `--force` pin now actually means "findings accepted".** Previously the
  invocation hook, `verify`, and the MCP gate re-flagged a force-pinned skill on
  every check — the human's explicit accept was unenforceable. Now a pin recorded
  with `verdict: "flagged"` passes for **exactly those bytes** (surfaced as
  `· accepted findings`); any content change, or the same flags appearing on an
  entry pinned *clean* (same bytes, newer detection), still fails. Surfaced by
  scanning the official Claude Code marketplace, where instructional skills that
  legitimately discuss credential handling trip the sensitive-path/secret-env
  heuristics — the accept path makes those FPs one deliberate decision instead of
  a standing reason to bypass the gate.

## [0.3.0] - 2026-07-02

### Added
- **Claude Code skills, first class** — the skills-marketplace surface:
  - `canon scan --claude` / `canon add --claude [--sign]` discover and vet every
    skill Claude Code can see (`.claude/skills/` project scope + `~/.claude/skills/`
    user scope; a project skill shadows a same-named user skill, matching Claude
    Code's own resolution). Project skills pin with portable forward-slash
    relative paths, so a committed `canon.lock` verifies on any OS.
  - **`canon hook claude`** — a Claude Code PreToolUse hook (matcher: `Skill`)
    that re-checks the exact directory about to run at the moment it's invoked
    and blocks it (exit 2, reason fed back to the model) if it drifted or turned
    poisonous. Default policy protects the pinned set (unpinned skills pass);
    `--strict` turns `canon.lock` into a whitelist and fails CLOSED on a missing
    lock, an unresolvable skill (including `plugin:skill` forms), or a hook
    error. A corrupt lock fails closed in both modes; a pinned skill that has
    vanished from disk fails closed in both modes.
  - Skill names are validated as names (no path separators, no `..`, no
    dot-prefix), so a hostile `tool_input.skill` can't traverse out of the
    skill roots.
  - Library: `claudeSkillRoots` / `discoverClaudeSkills` / `resolveClaudeSkill`.

## [0.2.0] - 2026-06-19

### Added
- **Publisher trust** — `canon verify` now checks every signed entry against a
  **trust set**, so a signature attests *who* vetted a skill, not just *that* its
  bytes are unchanged. A cryptographically valid signature from a key you don't
  trust fails closed as `untrusted` (exit 1) instead of silently passing.
  - `canon key` — print this machine's public key + id to publish.
  - `canon trust add <pubkey> --name <who> [--repo]` / `canon trust list` /
    `canon trust remove <id>` — manage trusted publisher keys.
  - Trust resolves from three unioned sources: your own machine's key (implicit,
    so a local `--sign` round-trips), a user-global `~/.canon/trust.json`, and a
    repo-committed **`canon.trust`** — commit it and CI / a teammate's checkout
    verifies the publisher's signature with no extra setup.
  - `verify({ trustPath })` plus `keyId` / `loadTrust` / `trustKey` / `untrustKey`
    / `listTrust` are exported from the library.
- Stays deterministic and offline — no transparency log, no network.

## [0.1.0] - 2026-06-16

First public release — own your agent skills: the supply-chain gate for AI agents.

### Added
- **Scan** — inspect skills and MCP servers for poisoned descriptions and
  injection before they run (reuses `@askalf/warden`'s `scanMcpTools`).
- **Pin + verify** — `canon.lock` records a content hash for every approved
  skill / MCP server; `canon verify` fails (non-zero exit, CI-ready) on any
  drift from the locked state.
- **Sign** — optional Ed25519 signing/verification of the lockfile so an
  approved set can't be swapped underneath you.
- **Runtime gate** — `canon-mcp` proxies an MCP server and drops tools that
  aren't vetted/pinned; `canon guard` classifies each tool as
  vetted / drifted / unvetted / unpinned / poisoned.

[0.1.0]: https://github.com/askalf/canon/releases/tag/v0.1.0
