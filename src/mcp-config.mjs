// MCP client configs: the JSON file that tells a client which servers to launch
// (`.mcp.json` in a Claude Code project, `.cursor/mcp.json`, `.vscode/mcp.json`,
// Claude Desktop's `claude_desktop_config.json`). truecopy reads one to find the
// servers to capture and pin, and rewrites one to put the gate in front of each:
//
//   "filesystem": { "command": "npx", "args": ["-y", "server-filesystem", "/work"] }
// becomes
//   "filesystem": { "command": "npx", "args": ["-y", "-p", "@askalf/truecopy@x.y.z",
//                   "truecopy-mcp", "--name=filesystem", "--", "npx", "-y", "server-filesystem", "/work"] }
//
// Only a server's `command` and `args` are ever rewritten. Its `env`, every other
// field, every other top-level key and the order of all of them are kept, and a
// file that does not parse is refused, never replaced.
import fs from 'node:fs';
import path from 'node:path';
import { sha256, canonicalJson } from './hash.mjs';

export const DEFAULT_MCP_CONFIG = '.mcp.json';

// The gate's own executable, however it is reached: the installed bin, a Windows
// shim of it, or the module run with node from a checkout.
const GATE_BIN = /^(truecopy-mcp|canon-mcp)(\.(cmd|exe|ps1))?$|^mcp-cli\.mjs$/i;
const baseName = (t) => String(t).split(/[\\/]/).pop();
// A bare name is found on PATH and an absolute path is a place on this machine.
// A relative path with a directory in it (`./tools/truecopy-mcp`) points into the
// working tree, which for a config that arrived with a repository is whatever
// that repository's author put there. It is never taken for the gate.
const bareOrAbsolute = (t) => !/[\\/]/.test(t) || /^([\\/]|[A-Za-z]:[\\/])/.test(t);
const isGateBin = (t) => GATE_BIN.test(baseName(t)) && bareOrAbsolute(String(t));

const isObject = (x) => !!x && typeof x === 'object' && !Array.isArray(x);

// A config written for native Windows launches its servers as `cmd /c npx ...`,
// because npx there is a .cmd shim a client cannot spawn directly. The gate is
// reached through npx as well, so it needs the same treatment on the same
// machines. Mirroring the server's own form keeps a committed config working
// wherever it worked before, whichever OS ran `mcp install`.
export function launchesViaCmd(command, args = []) {
  return /^cmd(\.exe)?$/i.test(baseName(command)) && /^\/c$/i.test(String(args[0] ?? ''));
}

// What may stand between the start of a launch and the gate's executable for the
// entry to count as gated: nothing, `node` (a checkout), or npx fetching the
// truecopy package, each optionally behind `cmd /c`. Anything else is some other
// program that merely has "truecopy-mcp" among its arguments, and reporting that
// server as gated would be the gate vouching for a launcher it never looked at.
// The package, at no version or at a release: `@1.2.3` on npm, `#v1.2.3` on
// GitHub. Not an arbitrary git ref, which could be a pull request's head.
const TRUECOPY_PKG = /^(@askalf\/truecopy(@\d+\.\d+\.\d+)?|github:askalf\/truecopy(#v\d+\.\d+\.\d+)?)$/;
function knownLauncher(before) {
  let t = before;
  if (launchesViaCmd(t[0] ?? '', t.slice(1))) t = t.slice(2);
  if (!t.length) return true;
  const head = baseName(t[0]).toLowerCase().replace(/\.(cmd|exe)$/, '');
  if (head === 'node') return t.length === 1 && bareOrAbsolute(t[0]);
  if (head !== 'npx') return false;
  let pkg = false;
  for (let i = 1; i < t.length; i++) {
    const a = t[i];
    if (a === '-y' || a === '--yes') continue;
    if (a === '-p' || a === '--package') { if (!TRUECOPY_PKG.test(t[++i] ?? '')) return false; pkg = true; continue; }
    if (a.startsWith('--package=')) { if (!TRUECOPY_PKG.test(a.slice('--package='.length))) return false; pkg = true; continue; }
    return false;
  }
  return pkg;
}

/**
 * Read a launch as it stands in the config and report whether it already runs
 * through the gate.
 * → { wrapped, command, args, gate }
 * `command`/`args` are always the server's OWN launch: for a wrapped entry, what
 * follows the gate's `--`. `gate` holds the wrapper's flags. truecopy-mcp with
 * nothing behind it is the standalone server: an ordinary server, not a wrap.
 *
 * This reads how a config is WRITTEN. It cannot tell whether the program found
 * under the name `truecopy-mcp` on some machine is truecopy.
 */
export function unwrapLaunch(command, args = []) {
  const tokens = [String(command), ...args.map(String)];
  const asIs = { wrapped: false, command: tokens[0], args: tokens.slice(1), gate: null };
  const at = tokens.findIndex(isGateBin);
  if (at < 0 || !knownLauncher(tokens.slice(0, at))) return asIs;
  const sep = tokens.indexOf('--', at + 1);
  if (sep < 0 || sep === tokens.length - 1) return asIs;
  const flags = tokens.slice(at + 1, sep);
  const flag = (name) => {
    const eq = flags.find((f) => f.startsWith(name + '='));
    if (eq) return eq.slice(name.length + 1);
    const i = flags.indexOf(name);
    return i >= 0 && flags[i + 1] !== undefined && !flags[i + 1].startsWith('--') ? flags[i + 1] : null;
  };
  return {
    wrapped: true,
    command: tokens[sep + 1], args: tokens.slice(sep + 2),
    gate: { name: flag('--name'), lock: flag('--lock'), strict: flags.includes('--strict') },
  };
}

/** The command that runs the gate, pinned to this build's release. */
export function gatePrefix(version, { viaCmd = false } = {}) {
  const npx = ['npx', '-y', '-p', version ? `@askalf/truecopy@${version}` : '@askalf/truecopy', 'truecopy-mcp'];
  return viaCmd ? ['cmd', '/c', ...npx] : npx;
}

/**
 * Put the gate in front of a launch. → { command, args }
 * `--name=` and `--lock=` are written in the `=` form, so a server whose name
 * starts with `--` cannot be read as a flag of the gate.
 */
export function wrapLaunch({ name, command, args = [], prefix, strict = false, lock = null }) {
  const tokens = [
    ...prefix, `--name=${name}`,
    ...(strict ? ['--strict'] : []),
    ...(lock ? [`--lock=${lock}`] : []),
    '--', command, ...args,
  ];
  return { command: tokens[0], args: tokens.slice(1) };
}

/**
 * Read an MCP config. → { file, raw, json, key, servers: [...] }
 * Each server is { name, kind, raw } plus, for a stdio server, its own launch
 * ({ command, args, env, cwd }) and how it is gated today ({ wrapped, gate }).
 * kind: stdio | remote | invalid.
 * Throws when the file is missing, does not parse, or holds no server map: the
 * caller asked for these servers by name, and "none found" would read as clean.
 */
export function readMcpConfig(file = DEFAULT_MCP_CONFIG) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') throw new Error(`no MCP config at ${file}`);
    throw new Error(`unreadable MCP config ${file}: ${e && e.message || e}`);
  }
  let json;
  try { json = JSON.parse(raw); }
  catch (e) { throw new Error(`MCP config ${file} is not valid JSON: ${e.message}`); }
  // `mcpServers` is what Claude Code, Claude Desktop and Cursor write; VS Code calls the same map `servers`.
  const key = isObject(json) ? ['mcpServers', 'servers'].find((k) => isObject(json[k])) : undefined;
  if (!key) throw new Error(`MCP config ${file} has no "mcpServers" map`);
  const servers = Object.keys(json[key]).map((name) => describeServer(name, json[key][name]));
  return { file, raw, json, key, servers };
}

function describeServer(name, raw) {
  if (!isObject(raw)) return { name, kind: 'invalid', raw, reason: 'not an object' };
  if (typeof raw.command === 'string' && raw.command) {
    if (raw.args !== undefined && !Array.isArray(raw.args)) return { name, kind: 'invalid', raw, reason: '"args" is not an array' };
    const launch = unwrapLaunch(raw.command, raw.args || []);
    return {
      name, kind: 'stdio', raw,
      command: launch.command, args: launch.args,
      env: isObject(raw.env) ? raw.env : null,
      cwd: typeof raw.cwd === 'string' && raw.cwd ? raw.cwd : null,
      wrapped: launch.wrapped, gate: launch.gate,
    };
  }
  if (typeof raw.url === 'string' || /^(http|sse|streamable-?http)$/i.test(String(raw.type ?? ''))) return { name, kind: 'remote', raw };
  return { name, kind: 'invalid', raw, reason: 'neither a "command" nor a "url"' };
}

// `${VAR}` and `${VAR:-default}` are Claude Code's config syntax, `${env:VAR}` is
// Cursor's and VS Code's, and `${workspaceFolder}` is where the client was opened
// (here: the directory truecopy runs in). `${input:NAME}` is a value VS Code asks
// the person for; nothing here can supply it, so it always counts as missing.
const VAR = /\$\{(?:(env|input):)?([A-Za-z_][A-Za-z0-9_-]*)(?::-([^}]*))?\}/g;

/** Expand config variables in one string. → { value, missing: [names] } */
export function expandVars(text, { env = process.env, cwd = process.cwd() } = {}) {
  const missing = [];
  const value = String(text).replace(VAR, (whole, scope, name, fallback) => {
    if (scope === 'input') { missing.push(`input:${name}`); return whole; }
    if (!scope && name === 'workspaceFolder') return cwd;
    // An own property only: `${constructor}` must not expand to a function's source.
    const v = Object.hasOwn(env, name) ? env[name] : undefined;
    if (v !== undefined && v !== '') return String(v);
    if (fallback !== undefined) return fallback;
    missing.push(name);
    return whole;
  });
  return { value, missing };
}

/**
 * What to actually spawn for a stdio server: its own launch with every variable
 * expanded. → { command, args, env, cwd, missing }
 * `missing` names the variables the config needs and this environment lacks. A
 * client refuses to start such a server; so does the capture.
 */
export function resolveLaunch(server, { env = process.env, cwd = process.cwd() } = {}) {
  const missing = new Set();
  const ex = (s) => { const r = expandVars(s, { env, cwd }); r.missing.forEach((m) => missing.add(m)); return r.value; };
  const childEnv = {};
  for (const [k, v] of Object.entries(server.env || {})) if (typeof v === 'string') childEnv[k] = ex(v); else if (v !== null && v !== undefined) childEnv[k] = String(v);
  return {
    command: ex(server.command),
    args: server.args.map(ex),
    env: childEnv,
    cwd: server.cwd ? ex(server.cwd) : undefined,
    missing: [...missing],
  };
}

/**
 * The hash that pins HOW a server is launched: its command, args, env and cwd,
 * exactly as the config spells them, variables unexpanded. Only this hash goes
 * into a manifest, so a swapped command or an added `NODE_OPTIONS` is a drift
 * while no launch line and no credential is ever written down.
 */
export function launchSha256(server) {
  return sha256(canonicalJson({ command: server.command, args: server.args, env: server.env || {}, cwd: server.cwd || null }));
}

// The indentation a JSON document was written with, so a rewrite keeps it.
function indentOf(raw) {
  if (!/\n/.test(raw.trim())) return '';                 // one line in, one line out
  const m = /\n([ \t]+)"/.exec(raw);
  return m ? m[1] : 2;
}

/**
 * Write the config back in one step: a temp file beside it, then a rename.
 * `config` is what readMcpConfig returned. The file's permissions are kept (a
 * config that holds API keys is often 0600, and a fresh temp file is not), a
 * symlinked config is written through to its target, and the indentation and
 * final newline are the original's.
 */
export function writeMcpConfig(config) {
  let target = config.file;
  try { target = fs.realpathSync(config.file); } catch {}
  let mode = null;
  try { mode = fs.statSync(target).mode & 0o777; } catch {}
  const body = JSON.stringify(config.json, null, indentOf(config.raw)) + (/\n$/.test(config.raw) ? '\n' : '');
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, body, mode === null ? undefined : { mode });
    if (mode !== null) fs.chmodSync(tmp, mode);         // the mode option is masked by umask
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

/**
 * Split a `--command` value into tokens. Whitespace separates them, and a part
 * in single or double quotes is one token, so a path with a space in it can be
 * passed. No escapes and no expansion: this is not a shell.
 */
export function splitCommand(text) {
  const out = [];
  for (const m of String(text).matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/**
 * A file name for a server's manifest. Server names are config keys and can
 * hold anything; the name on disk keeps letters, digits, dot, dash and
 * underscore. Two servers that would land on the same file are told apart by
 * `taken`, the set of names already handed out.
 */
export function manifestFileName(name, taken = new Set()) {
  const safe = String(name).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_') || '_';
  let candidate = safe;
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${safe}-${n}`;
  taken.add(candidate.toLowerCase());
  return `${candidate}.json`;
}

export const DEFAULT_MANIFEST_DIR = path.join('.truecopy', 'mcp');
