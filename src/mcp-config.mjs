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
import crypto from 'node:crypto';
import { sha256, canonicalJson } from './hash.mjs';
import { isSigningKeyName } from './sign.mjs';

export const DEFAULT_MCP_CONFIG = '.mcp.json';

// Paths are read by the rules of the platform the config is used on (this one,
// unless a caller says otherwise). `C:/tools/mcp-cli.mjs` is an absolute path on
// Windows; on Linux it is a file under a directory named `C:` in the working
// tree, and a repository can ship one.
const WINDOWS = 'win32';
const baseName = (t, platform) => String(t).split(platform === WINDOWS ? /[\\/]/ : /\//).pop();
const isAbsolute = (t, platform) => (platform === WINDOWS ? /^([\\/]|[A-Za-z]:[\\/])/.test(t) : t.startsWith('/'));
/** Whether a program or script named in a launch is an absolute path, by `platform`'s rules. */
export const isAbsolutePath = (t, platform = process.platform) => isAbsolute(String(t), platform);
// A bare name has no directory in it: no separator, and on Windows no drive
// either (`C:tool` is relative to a directory on that drive).
const isBare = (t, platform) => (platform === WINDOWS ? !/[\\/:]/.test(t) : !t.includes('/'));
// A bare name is found on PATH and an absolute path is a place on this machine.
// A relative path with a directory in it (`./tools/truecopy-mcp`) points into the
// working tree, which for a config that arrived with a repository is whatever
// that repository's author put there. No program on the way to the gate may be
// named that way: not the gate, and not the cmd, node or npx in front of it.
const bareOrAbsolute = (t, platform) => isBare(t, platform) || isAbsolute(t, platform);
const programIs = (t, name, platform) => new RegExp(`^${name}(\\.(cmd|exe))?$`, 'i').test(baseName(t, platform)) && bareOrAbsolute(t, platform);
// The gate's own executable: the installed bin (or a Windows shim of it) ...
const isGateExe = (t, platform) => programIs(t, '(truecopy-mcp|canon-mcp)', platform);
// ... or the module in a checkout, which is a file and so has to be an absolute
// path: `node mcp-cli.mjs` runs whatever file of that name is in the directory.
const isGateModule = (t, platform) => /^mcp-cli\.mjs$/i.test(baseName(t, platform)) && isAbsolute(t, platform);

const isObject = (x) => !!x && typeof x === 'object' && !Array.isArray(x);

// A config written for native Windows launches its servers as `cmd /c npx ...`,
// because npx there is a .cmd shim a client cannot spawn directly. The gate is
// reached through npx as well, so it needs the same treatment on the same
// machines. Mirroring the server's own form keeps a committed config working
// wherever it worked before, whichever OS ran `mcp install`.
export function launchesViaCmd(command, args = []) {
  return /^cmd(\.exe)?$/i.test(baseName(command, WINDOWS)) && /^\/c$/i.test(String(args[0] ?? ''));
}

// The package, at no version or at a release: `@1.2.3` on npm, `#v1.2.3` on
// GitHub. Not an arbitrary git ref, which could be a pull request's head.
const TRUECOPY_PKG = /^(?:@askalf\/truecopy(?:@(\d+\.\d+\.\d+))?|github:askalf\/truecopy(?:#v(\d+\.\d+\.\d+))?)$/;
// → { version } for the package (null when none is named), or null for anything else
const truecopyPkg = (spec) => { const m = TRUECOPY_PKG.exec(spec ?? ''); return m ? { version: m[1] || m[2] || null } : null; };

// Releases up to this one pass a server's `instructions` through unread. A gate
// pinned to one of them is still a gate `mcp install` can upgrade and
// `mcp uninstall` can remove, but it is not the gate `mcp status` vouches for.
const LAST_RELEASE_WITHOUT_INSTRUCTIONS_GATE = '0.10.6';
const versionParts = (v) => String(v).split('.').map(Number);
export const newerThan = (a, b) => { const x = versionParts(a), y = versionParts(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };

/**
 * Why a gate written this way is not one `mcp status` can vouch for, or null.
 * `gate` is what unwrapLaunch read; `env` is the entry's own `env` block, which
 * the client hands to the gate as much as to the server behind it.
 */
export function gateConcern(gate, env = {}) {
  // First, because it is the one that changes which commands run at all. The
  // argument is named by its place and the character, never quoted: it may
  // hold a credential.
  if (gate.cmdSyntax) {
    return gate.cmdSyntax.char === VARIABLE
      ? `the gate runs behind cmd, and argument ${gate.cmdSyntax.at} names a variable the client fills in before cmd reads the line: what cmd makes of its value cannot be told from here`
      : `the gate runs behind cmd, which reads the ${gate.cmdSyntax.char} in argument ${gate.cmdSyntax.at} as syntax of its own, so what runs is not the line the config lists`;
  }
  if (gate.version && !newerThan(gate.version, LAST_RELEASE_WITHOUT_INSTRUCTIONS_GATE)) {
    return `the gate is pinned to truecopy ${gate.version}, which passes a server's instructions through unread (releases after ${LAST_RELEASE_WITHOUT_INSTRUCTIONS_GATE} check them)`;
  }
  const keys = Object.keys(env && typeof env === 'object' ? env : {});
  // Named by its place: a key like `NODE_OPTIONS=--require` carries part of a
  // value, and what reaches the gate is the variable in front of the `=`.
  const odd = keys.findIndex((k) => !PLAIN_ENV_NAME.test(k));
  if (odd >= 0) return `key ${odd + 1} of the entry's env is not a plain variable name, so what it sets for the gate cannot be told from here`;
  const redirect = keys.find(redirectsGate);
  if (redirect) return `the entry's env sets ${redirect}, which decides what runs as the gate`;
  return null;
}
// A name that reaches the environment as it is written, on every platform:
// no `=`, no `${...}`, nothing a case rule could fold into another name.
const PLAIN_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_.()-]*$/;

// Environment variables that choose which program a launcher finds or what code
// it loads first. Set in the entry's `env`, they come from whoever wrote the
// config and apply to the gate itself: PATH picks the `truecopy-mcp`,
// NODE_OPTIONS can preload a module into it, npm's settings pick the registry
// npx downloads it from. This covers what the launchers on the way read. It is
// not a sandbox.
function redirectsGate(name) {
  const n = String(name).toUpperCase();
  return ['PATH', 'PATHEXT', 'COMSPEC', 'NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT',
    // where npm and npx read the user's own settings and keep their cache, and which certificates Node trusts
    'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
    'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR'].includes(n)
    || n.startsWith('NPM_CONFIG_') || n.startsWith('DYLD_');
}

// Where the gate's executable sits in a launch, or -1. Only these forms count,
// each optionally behind `cmd /c`:
//   truecopy-mcp ...                              the installed bin
//   node /abs/path/mcp-cli.mjs ...                a checkout
//   npx [-y] -p @askalf/truecopy[@x.y.z] truecopy-mcp ...
// Anything else is some other program that merely has "truecopy-mcp" among its
// arguments, and reporting that server as gated would be the gate vouching for a
// launcher it never looked at.
// → { at, version, programs }: `version` is the release an npx form names, null
//   when the form names none (the bin on PATH, a checkout, the package at no
//   version). `programs` is every program and script the launch runs on the way
//   to the gate, the gate included, as the config spells them.
function findGate(tokens, platform) {
  const NONE = { at: -1, version: null, programs: [] };
  let i = 0;
  if (programIs(tokens[0], 'cmd', platform) && /^\/c$/i.test(tokens[1] ?? '')) i = 2;
  const lead = i ? [tokens[0]] : [];
  const head = tokens[i];
  if (head === undefined) return NONE;
  if (isGateExe(head, platform) || isGateModule(head, platform)) return { at: i, version: null, programs: [...lead, head] };
  if (programIs(head, 'node', platform)) return tokens[i + 1] !== undefined && isGateModule(tokens[i + 1], platform) ? { at: i + 1, version: null, programs: [...lead, head, tokens[i + 1]] } : NONE;
  if (!programIs(head, 'npx', platform)) return NONE;
  let pkg = null;
  for (let j = i + 1; j < tokens.length; j++) {
    const a = tokens[j];
    if (a === '-y' || a === '--yes') continue;
    const spec = a === '-p' || a === '--package' ? tokens[++j] : a.startsWith('--package=') ? a.slice('--package='.length) : undefined;
    if (spec !== undefined || a === '-p' || a === '--package') {
      // one package, named once: with two, which one's bin runs is npx's call
      if (pkg || !(pkg = truecopyPkg(spec))) return NONE;
      continue;
    }
    // npx runs a bin of the package by its name: not a path, not a file.
    // The bin is a program on the way too: npx runs it by name through a shell,
    // which on Windows looks in the directory it starts in before the package.
    return pkg && /^(truecopy-mcp|canon-mcp)$/.test(a) ? { at: j, version: pkg.version, programs: [...lead, head, a] } : NONE;
  }
  return NONE;
}

// The gate's flags, read the one way every reader agrees on: `--strict`, and
// `--name` and `--lock` with a value, each at most once and nothing else. A
// launch that says `--name=a --name b` means one thing to this reader and another
// to truecopy-mcp, so it is not read at all. → { name, lock, strict } or null
function gateFlags(flags) {
  const gate = { name: null, lock: null, strict: false };
  for (let j = 0; j < flags.length; j++) {
    const f = flags[j];
    if (f === '--strict') { if (gate.strict) return null; gate.strict = true; continue; }
    const key = ['name', 'lock'].find((k) => f === `--${k}` || f.startsWith(`--${k}=`));
    if (!key || gate[key] !== null) return null;
    const value = f.includes('=') ? f.slice(key.length + 3) : flags[++j];
    if (value === undefined || value === '' || (!f.includes('=') && value.startsWith('-'))) return null;
    gate[key] = value;
  }
  return gate;
}

/**
 * Read a launch as it stands in the config and report whether it already runs
 * through the gate.
 * → { wrapped, command, args, gate }
 * `command`/`args` are always the server's OWN launch: for a wrapped entry, what
 * follows the gate's `--`. `gate` holds the wrapper's flags, the release an npx
 * form names, and the programs the launch runs to reach the gate. Being
 * recognised here is what lets `mcp install` upgrade a
 * wrapper and `mcp uninstall` remove it; whether `mcp status` vouches for it is
 * a further question (gateConcern). truecopy-mcp with
 * nothing behind it is the standalone server: an ordinary server, not a wrap.
 *
 * This reads how a config is WRITTEN. It cannot tell whether the program found
 * under the name `truecopy-mcp` on some machine is truecopy. `platform` says
 * whose path rules apply: the machine the config is used on.
 */
export function unwrapLaunch(command, args = [], { platform = process.platform } = {}) {
  const tokens = [String(command), ...args.map(String)];
  const asIs = { wrapped: false, command: tokens[0], args: tokens.slice(1), gate: null };
  const { at, version, programs } = findGate(tokens, platform);
  if (at < 0) return asIs;
  const sep = tokens.indexOf('--', at + 1);
  if (sep < 0 || sep === tokens.length - 1) return asIs;
  const gate = gateFlags(tokens.slice(at + 1, sep));
  if (!gate) return asIs;
  // Behind `cmd /c` the whole line is read by cmd before anything runs: `&`
  // ends the gate's command and starts another, `%NAME%` is filled in from the
  // environment. Where the first such character is (which argument of the
  // entry, counted from 1) is kept for gateConcern; the launch is still a gate
  // `mcp install` and `mcp uninstall` know how to handle.
  let cmdSyntax = null;
  if (programs.length && programs[0] === tokens[0] && at >= 2 && /^\/c$/i.test(tokens[1] ?? '')) {
    // A variable counts as much as the character it may turn into: the client
    // fills `${UNSET:-&}` in first, and cmd reads what comes out.
    const i = tokens.findIndex((t, n) => n >= 2 && (CMD_SYNTAX.test(t) || t.includes('${')));
    if (i >= 0) {
      const ch = (CMD_SYNTAX.exec(tokens[i]) || [VARIABLE])[0];
      cmdSyntax = { at: i, char: ch === '\r' || ch === '\n' ? 'line break' : ch };
    }
  }
  return { wrapped: true, command: tokens[sep + 1], args: tokens.slice(sep + 2), gate: { ...gate, version, programs, ...(cmdSyntax ? { cmdSyntax } : {}) } };
}
// Characters cmd acts on outside (and `%` also inside) quotes.
const CMD_SYNTAX = /[%^&|<>"\r\n]/;
/** What `gate.cmdSyntax.char` holds when the argument names a variable rather than a character. */
export const VARIABLE = 'variable';

// The fields of a stdio entry that are known, and known to leave the way the
// process is started alone. Anything else is a field some client may read as
// part of the launch: VS Code loads `envFile` into the environment, which can
// carry the NODE_OPTIONS that `env` is checked for.
const LAUNCH_FIELDS = ['type', 'command', 'args', 'env', 'cwd'];
const INERT_FIELDS = ['disabled', 'description', 'timeout', 'autoApprove', 'alwaysAllow', 'disabledTools', 'transportType'];
/** A field of a config entry that may change how its process is started, or null. */
export function unknownLaunchField(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return Object.keys(raw).find((k) => !LAUNCH_FIELDS.includes(k) && !INERT_FIELDS.includes(k)) ?? null;
}

/**
 * Whether `prefix` is a way to run the gate that unwrapLaunch will recognise
 * again, with no flag of its own: `mcp install` adds the flags.
 */
export function isGatePrefix(prefix, { platform = process.platform } = {}) {
  if (!Array.isArray(prefix) || !prefix.length) return false;
  const u = unwrapLaunch(prefix[0], [...prefix.slice(1), '--', 'x'], { platform });
  return u.wrapped && u.gate.name === null && u.gate.lock === null && !u.gate.strict && u.command === 'x' && !u.args.length;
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
export function readMcpConfig(file = DEFAULT_MCP_CONFIG, { platform = process.platform } = {}) {
  // The path is resolved once, by the filesystem, as it is written: links
  // followed, and `..` taken from wherever the path has led by then. The file
  // that resolves to is the one read here and the one writeMcpConfig replaces.
  let target, raw;
  try { target = fs.realpathSync.native(file); raw = fs.readFileSync(target, 'utf8'); }
  catch (e) {
    if (e && e.code === 'ENOENT') throw new Error(`no MCP config at ${file}`);
    throw new Error(`unreadable MCP config ${file}: ${e && e.message || e}`);
  }
  let json;
  try { json = JSON.parse(raw); }
  catch (e) { throw new Error(`MCP config ${file} is not valid JSON: ${e.message}`); }
  // `mcpServers` is what Claude Code, Claude Desktop and Cursor write; VS Code calls the same map `servers`.
  const maps = isObject(json) ? ['mcpServers', 'servers'].filter((k) => isObject(json[k])) : [];
  if (!maps.length) throw new Error(`MCP config ${file} has no "mcpServers" map`);
  // A file with both is read differently by different clients. Picking one here
  // would let an empty `mcpServers` hide every server VS Code launches from `servers`.
  if (maps.length > 1) throw new Error(`MCP config ${file} has both "mcpServers" and "servers": a client reads only one of them, and truecopy cannot tell which. Keep the one your client reads`);
  const key = maps[0];
  const servers = Object.keys(json[key]).map((name) => describeServer(name, json[key][name], platform));
  return { file, target, raw, json, key, servers };
}

function describeServer(name, raw, platform) {
  if (!isObject(raw)) return { name, kind: 'invalid', raw, reason: 'not an object' };
  if (typeof raw.command === 'string' && raw.command) {
    if (raw.args !== undefined && !Array.isArray(raw.args)) return { name, kind: 'invalid', raw, reason: '"args" is not an array' };
    const launch = unwrapLaunch(raw.command, raw.args || [], { platform });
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
// So does the signing key: a config cannot ask for it by name.
const VAR_NAME = /(?:(env|input):)?([A-Za-z_][A-Za-z0-9_-]*)/y;

/** Expand config variables in one string. → { value, missing: [names] } */
export function expandVars(text, { env = process.env, cwd = process.cwd() } = {}) {
  const s = String(text);
  const missing = [];
  let value = '', at = 0;
  // One pass, by hand: every character is looked at a bounded number of times,
  // whatever the string holds. `${NAME}` or `${NAME:-default}`, default up to the next `}`.
  for (;;) {
    const open = s.indexOf('${', at);
    if (open < 0) break;
    VAR_NAME.lastIndex = open + 2;
    const m = VAR_NAME.exec(s);
    let end = -1, fallback;
    if (m) {
      const after = VAR_NAME.lastIndex;
      if (s[after] === '}') end = after;
      else if (s.startsWith(':-', after)) {
        end = s.indexOf('}', after + 2);
        if (end < 0) break;                      // no `}` left: nothing further can be a variable
        fallback = s.slice(after + 2, end);
      }
    }
    if (end < 0) { value += s.slice(at, open + 2); at = open + 2; continue; }
    const [, scope, name] = m;
    const whole = s.slice(open, end + 1);
    value += s.slice(at, open);
    at = end + 1;
    if (scope === 'input') { missing.push(`input:${name}`); value += whole; continue; }
    if (isSigningKeyName(name)) { missing.push(name); value += whole; continue; }
    if (!scope && name === 'workspaceFolder') { value += cwd; continue; }
    // An own property only: `${constructor}` must not expand to a function's source.
    const v = Object.hasOwn(env, name) ? env[name] : undefined;
    if (v !== undefined && v !== '') value += String(v);
    else if (fallback !== undefined) value += fallback;
    else { missing.push(name); value += whole; }
  }
  return { value: value + s.slice(at), missing };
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
  for (const [k, v] of Object.entries(server.env || {})) {
    if (isSigningKeyName(k)) continue;           // never set for a server, whatever the config says
    if (typeof v === 'string') childEnv[k] = ex(v); else if (v !== null && v !== undefined) childEnv[k] = String(v);
  }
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
  // The file that was read, never the path worked out a second way: resolving
  // `api/../config.json` on paper names a different file from the one the
  // filesystem opened when `api` is a link.
  const { target } = config;
  if (typeof target !== 'string' || !target) throw new Error(`cannot write ${config.file}: it was not read through readMcpConfig`);
  let mode = null;
  try { mode = fs.statSync(target).mode & 0o777; } catch {}
  const body = JSON.stringify(config.json, null, indentOf(config.raw)) + (/\n$/.test(config.raw) ? '\n' : '');
  writeFileAtomic(target, body, mode);
}

/**
 * Replace `file` in one step: a temp file beside it, then a rename. The temp file
 * is created exclusively under a name nobody can predict, so a file or link that
 * is already there is never written through, and only a temp file this call
 * created is ever removed.
 */
export function writeFileAtomic(file, body, mode = null) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmp, body, { flag: 'wx', ...(mode === null ? {} : { mode }) });
  try {
    if (mode !== null) fs.chmodSync(tmp, mode);         // the mode option is masked by umask
    fs.renameSync(tmp, file);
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
