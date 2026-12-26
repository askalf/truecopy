# Commands, sources and the library

## Install

```bash
npm i -g @askalf/truecopy                # latest, from npm
npm i -g @askalf/truecopy@0.11.0         # pinned release
```

> Also installable straight from GitHub: `npm i -g github:askalf/truecopy`. Every command below runs one-shot with `npx -y @askalf/truecopy` (or `npx -y github:askalf/truecopy`).

## Commands

```bash
truecopy scan ./mcp-server.json          # poison-scan a skill / MCP manifest / directory
truecopy add  ./mcp-server.json --sign   # vet + pin into truecopy.lock (refuses a poisoned skill)
truecopy verify                          # re-check every pinned skill for drift / poisoning  (CI: exit 1 on any fail)
truecopy diff ./mcp-server.json          # what changed since you pinned it
truecopy list                            # the pinned set
truecopy remove old-skill                # un-pin a deprecated skill — drops its lock entry, no hand-editing (a signed lock would flag that as tampering)
truecopy guard -- npm start              # verify the lock, then launch only if it's clean
truecopy add --claude --claude-plugins --sign   # pin every Claude Code skill — project, user, and marketplace-plugin scope
truecopy hook install                    # …and wire the invocation-time gate into .claude/settings.json
truecopy add --mcp                       # start every stdio server in .mcp.json, capture its tools and instructions, pin them
truecopy add .truecopy/mcp/filesystem.json --sign   # sign a reviewed pin by name, in a job that starts no server (with CANON_SIGNING_KEY set, nothing is started)
truecopy mcp install                     # route each pinned server through truecopy-mcp (mcp uninstall undoes it, mcp status shows where things stand)
truecopy mcp status --strict --trust-gate /opt/truecopy/src/mcp-cli.mjs   # count a gate reached by an absolute path you vouch for
truecopy verify --mcp                    # hold each live server to its pin: a changed, added or removed tool is drift, and so is a changed launch
truecopy snapshot --name fs --out fs.json -- <server cmd>   # capture one server from its command line
```

The MCP commands are covered in [Gate MCP servers](mcp.md).

Run the whole story: `npm run demo`.

## What you can pin

| Source | Identity (what's hashed) | What's scanned |
|---|---|---|
| an **MCP manifest** (`.json` with a `tools` array; `add --mcp` writes one from the live server) | the canonical tool set | every tool's name + description + schema, and the server's `instructions` |
| a **skill directory** (`SKILL.md` + files) | a manifest of per-file hashes | the instruction/text files |
| a single **file** | its bytes | its text |

## Library

```js
import { scan, pin, verify, diff } from '@askalf/truecopy';

const r = scan('./mcp-server.json');     // { verdict: 'clean' | 'flagged', findings }
if (r.verdict === 'flagged') throw new Error('poisoned skill');

verify();                                 // { ok, results: [{ name, status: 'ok'|'drifted'|'poisoned'|... }] }
```
