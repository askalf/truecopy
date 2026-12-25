// The MCP side of the lifecycle, from the client config: capture each server a
// config launches, pin what was captured, hold the live server to that pin
// later, and put the runtime gate in front of it. The CLI's `--mcp` flag and its
// `mcp` command are thin wrappers over what is here.
import fs from 'node:fs';
import path from 'node:path';
import { loadSkill, manifestSkill, skillHash } from './skill.mjs';
import { scanSkill, launchRisk } from './scan.mjs';
import { readLock, resolveLock, withGuard } from './lock.mjs';
import { isSigningKeyName, SIGNING_KEY_ENV } from './sign.mjs';
import { captureServer, buildManifest } from './snapshot.mjs';
import {
  readMcpConfig, writeMcpConfig, writeFileAtomic, resolveLaunch, expandVars, wrapLaunch, isGatePrefix, gatePrefix, launchesViaCmd, launchSha256,
  manifestFileName, DEFAULT_MCP_CONFIG, DEFAULT_MANIFEST_DIR,
} from './mcp-config.mjs';
import { partsOf, diffParts, verify } from './index.mjs';

const REMOTE = 'a remote server; truecopy captures and gates stdio servers';

/**
 * The check on a launch before anything is started. → { blocked, findings }
 * A config is something truecopy is asked to vet, and vetting it must not mean
 * running whatever it says: a launch command redstamp rates black is never
 * started from a config. Everything else starts, the way the MCP client would
 * start it.
 */
export function scanLaunch(name, command, args) {
  const { tier, why } = launchRisk(command, args);
  return tier === 'black'
    ? { blocked: true, findings: [{ tool: `${name} (launch)`, flags: why.length ? why : ['rated dangerous'], severity: 'critical' }] }
    : { blocked: false, findings: [] };
}

/**
 * Capture one stdio server from a config.
 * → { name, status: 'captured', manifest, skill }
 *   { name, status: 'flagged', findings }        launch refused, nothing started
 *   { name, status: 'skipped', reason }          a remote server
 *   { name, status: 'error', error }             could not start or did not answer
 */
export async function captureConfigServer(server, { source, timeoutMs, clientVersion, onLaunch, env = process.env, cwd = process.cwd() } = {}) {
  const { name } = server;
  if (server.kind === 'remote') return { name, status: 'skipped', reason: REMOTE };
  if (server.kind !== 'stdio') return { name, status: 'error', error: `not a server entry: ${server.reason}` };

  // The launch is judged twice: as the config spells it, and as it will actually
  // run. `${A:-curl} ... ${P:-|} ${S:-sh}` reads as nothing in particular until
  // its defaults are filled in, and what gets spawned is the filled-in line.
  const launch = resolveLaunch(server, { env, cwd });
  for (const [command, args] of [[server.command, server.args], [launch.command, launch.args]]) {
    const pre = scanLaunch(name, command, args);
    if (pre.blocked) return { name, status: 'flagged', findings: pre.findings };
  }
  if (launch.missing.some(isSigningKeyName)) return { name, status: 'error', error: `the config asks for \${${SIGNING_KEY_ENV}}: truecopy does not hand its signing key to a server` };
  if (launch.missing.length) return { name, status: 'error', error: `the config needs ${launch.missing.map((m) => '${' + m + '}').join(', ')}, which ${launch.missing.length > 1 ? 'are' : 'is'} not set here` };
  onLaunch?.(server);
  try {
    const capture = await captureServer({ command: launch.command, args: launch.args, env: launch.env, cwd: launch.cwd, timeoutMs, clientVersion });
    // Building the manifest reads what the server sent, so it fails the same way.
    const manifest = buildManifest({ name, capture, launchSha256: launchSha256(server) });
    return { name, status: 'captured', manifest, skill: manifestSkill(manifest, source || name) };
  } catch (e) { return { name, status: 'error', error: e && e.message || String(e) }; }
}

/** Where each server's manifest is written: one file per server under `dir`. */
export function manifestPaths(servers, dir = DEFAULT_MANIFEST_DIR) {
  const taken = new Set();
  const out = new Map();
  for (const s of servers) out.set(s.name, path.join(dir, manifestFileName(s.name, taken)).replace(/\\/g, '/'));
  return out;
}

/** Write a manifest in one step, creating its directory. */
export function writeManifest(file, manifest) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(manifest, null, 2) + '\n');
}

// A manifest path that `add --mcp` builds from a directory in the repository and
// a server name must stay where it points. A repository can ship `.truecopy/mcp`
// as a link to its own root and name a server `package`: the write would then
// replace `package.json`. So no component below the working directory may be a
// symlink, and neither may the file itself.
function refuseSymlinks(file) {
  let rel = file;
  if (path.isAbsolute(file)) {
    // The absolute spelling of a place below the working directory is the same
    // place. Anywhere else is somewhere the person typed in full.
    rel = path.relative(process.cwd(), file);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
  }
  let at = '';
  for (const part of path.normalize(rel).split(path.sep)) {
    at = at ? path.join(at, part) : part;
    if (part === '..' || part === '.') continue;
    let st;
    try { st = fs.lstatSync(at); } catch { return; }   // not there yet: nothing below it either
    if (st.isSymbolicLink()) throw new Error(`${at.replace(/\\/g, '/')} is a symlink: refusing to write a manifest through it`);
  }
}

/**
 * The name of another lock entry whose pinned source is `file`, or null.
 * Writing server A's manifest over the file entry B is pinned to would turn B
 * into a drift nobody asked for.
 */
export function manifestOwner(lock, file, name) {
  const same = path.resolve(file);
  for (const [other, entry] of Object.entries(lock.skills || {})) {
    if (other !== name && entry && typeof entry.source === 'string' && path.resolve(entry.source) === same) return other;
  }
  return null;
}

/**
 * Why `add --mcp` must not pin server `name` from `file`, or null.
 * `add --mcp` takes both the name and the file from a config somebody else may
 * have written, so it replaces nothing but an MCP pin of that same name: not a
 * skill that happens to share the name, and not the source file of another pin.
 */
export function pinConflict(lock, file, name) {
  const existing = lock.skills[name];
  if (existing && existing.kind !== 'mcp') {
    return `"${name}" is already pinned as a ${existing.kind || 'skill'} (${existing.source}): add --mcp does not replace it with a server of the same name. Rename the server in the config, or remove that pin first (truecopy remove ${name})`;
  }
  const owner = manifestOwner(lock, file, name);
  if (owner) return `${file} is the pinned source of "${owner}": writing this server's manifest there would turn that pin into a drift. Choose another directory with --manifests`;
  return null;
}

/**
 * Put a newly captured manifest in place and run `commit` (the pin). If the pin
 * does not go through, the file is put back the way it was: a signing key that
 * failed to load must not leave a new manifest beside a lock that still pins the
 * old one. → whatever `commit` returns
 *
 * The whole sequence (conflict check, replacement, pin, rollback) runs under a
 * guard on the manifest file. The lock's own guard covers the lock update only;
 * without this one, two `add --mcp` runs could interleave so that one run's
 * hash is pinned over the other run's file, and both report success.
 */
export function replaceManifest(file, manifest, commit, { lockPath = null, name = null, guard = {} } = {}) {
  refuseSymlinks(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A pin can wait on a keychain prompt, so the section is allowed to be slow.
  return withGuard(file, () => {
    if (lockPath) { const why = pinConflict(readLock(lockPath), file, name); if (why) throw new Error(why); }
    let previous = null;
    try { previous = fs.readFileSync(file); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
    writeManifest(file, manifest);
    try { return commit(); }
    catch (e) {
      try { if (previous === null) fs.unlinkSync(file); else writeFileAtomic(file, previous); } catch {}
      throw e;
    }
  }, { waitMs: 60_000, staleMs: 120_000, ...guard });
}

// The launch a pin vouches for, read from the pinned manifest itself and only
// while that file still hashes to the pin.
// → the pinned launch hash; null when the manifest pins no launch; undefined
//   when the manifest cannot be read or is no longer the pinned bytes.
function pinnedLaunch(entry) {
  try {
    const skill = loadSkill(entry.source);
    if (skill.kind !== 'mcp' || skillHash(skill) !== entry.hash) return undefined;
    const h = skill.manifestEnvelope?.launchSha256;
    return typeof h === 'string' && h ? h : null;
  } catch { return undefined; }
}

/**
 * Hold every server in the config to its pin, live: launch it, capture what it
 * serves now, and compare that with the lock.
 * → { ok, live: [{ name, status, ... }] }
 * status: ok | drifted | poisoned | unpinned | skipped | error
 *
 * A server is started only when all of this holds: its lock entry verifies
 * (unchanged manifest, and a trusted signature where one is recorded or
 * required), that manifest pins a launch, and the launch in the config is the
 * pinned one. So the command this runs is one somebody vetted with
 * `add --mcp`, not whatever the config says today. A launch that changed is
 * `drifted` with `(launch)` named; a server with no pinned launch is `unpinned`.
 * `unpinned` fails only under `strict`; `skipped` never fails.
 */
export async function verifyLive({ lockPath = resolveLock(), configPath = DEFAULT_MCP_CONFIG, strict = false, trustPath, requireSigned = false, timeoutMs, clientVersion, onLaunch } = {}) {
  const lock = readLock(lockPath, { mustExist: true });
  const { servers } = readMcpConfig(configPath);
  // Which lock entries verify: checked here, on the very entries used below, so
  // a lock that is rewritten while this runs cannot have one version verified
  // and another acted on.
  const lockStatus = new Map(verify({ lock, trustPath, requireSigned }).results.map((r) => [r.name, r.status]));
  const live = [];
  for (const server of servers) {
    const { name } = server;
    if (server.kind === 'remote') { live.push({ name, status: 'skipped', reason: REMOTE }); continue; }
    if (server.kind !== 'stdio') { live.push({ name, status: 'error', error: `not a server entry: ${server.reason}`, launched: false }); continue; }
    const entry = lock.skills[name] && lock.skills[name].kind === 'mcp' ? lock.skills[name] : null;
    if (!entry) { live.push({ name, status: 'unpinned', launched: false }); continue; }
    if (lockStatus.get(name) !== 'ok') { live.push({ name, status: 'error', error: `its lock entry does not verify (${lockStatus.get(name) || 'unknown'})`, launched: false }); continue; }
    const pinned = pinnedLaunch(entry);
    if (pinned === undefined) { live.push({ name, status: 'error', error: `its pinned manifest ${entry.source} could not be read back`, launched: false }); continue; }
    if (pinned === null) { live.push({ name, status: 'unpinned', reason: 'its launch is not pinned', launched: false }); continue; }
    if (pinned !== launchSha256(server)) { live.push({ name, status: 'drifted', added: [], removed: [], changed: ['(launch)'], launched: false }); continue; }

    const c = await captureConfigServer(server, { source: entry.source, timeoutMs, clientVersion, onLaunch });
    if (c.status === 'error') { live.push({ name, status: 'error', error: c.error }); continue; }
    if (c.status === 'flagged') { live.push({ name, status: 'poisoned', findings: c.findings, launched: false }); continue; }
    if (skillHash(c.skill) !== entry.hash) {
      live.push({ name, status: 'drifted', ...diffParts(entry.parts || {}, partsOf(c.skill)) });
      continue;
    }
    const s = scanSkill(c.skill);
    if (s.verdict === 'flagged' && entry.verdict !== 'flagged') { live.push({ name, status: 'poisoned', findings: s.findings }); continue; }
    live.push({ name, status: 'ok', tools: c.manifest.tools.length });
  }
  const fails = (r) => !(r.status === 'ok' || r.status === 'skipped' || (r.status === 'unpinned' && !strict));
  return { ok: !live.some(fails), live };
}

// A path as the filesystem resolves it, links followed, even when the file itself
// does not exist yet.
function realFile(p) {
  const abs = path.resolve(p);
  try { return fs.realpathSync(abs); } catch {}
  try { return path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)); } catch { return abs; }
}

// Where `rel` leads from the physical directory `from`, followed one component
// at a time the way the kernel follows it. `..` after a symlink goes to the
// parent of the link's TARGET, which a lexical resolve gets wrong: with `api`
// a link to `packages/api`, `api/../x` is `packages/x`, not `x`.
function follow(from, rel) {
  const absolute = path.isAbsolute(rel);
  let at = absolute ? path.parse(rel).root : from;
  for (const part of (absolute ? rel.slice(at.length) : rel).split(path.sep === '\\' ? /[\\/]+/ : /\/+/)) {
    if (!part || part === '.') continue;
    if (part === '..') { at = path.dirname(at); continue; }
    at = path.join(at, part);
    try { at = fs.realpathSync(at); } catch { /* not there: nothing below it to follow */ }
  }
  return at;
}
const isDirectory = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// The lock the gate in front of a server opens. The gate runs where the client
// starts the server: the server's `cwd` when the config sets one, else the
// directory the client was opened in (taken to be the one truecopy runs in). A
// `--lock` is read from there, and with none the gate opens that directory's
// default lock. Everything is resolved physically, and a directory that cannot
// be found here is an answer of its own, never a guess.
// → { dir, file } or { unknown: why }
function gateLock(server, lockFlag, { cwd, env }) {
  let dir;
  try { dir = fs.realpathSync(cwd); } catch { return { unknown: `the working directory (${cwd}) cannot be resolved` }; }
  if (server.cwd) {
    const d = expandVars(server.cwd, { env, cwd });
    if (d.missing.length) return { unknown: `the directory the server starts in (${server.cwd}) cannot be resolved here` };
    dir = follow(dir, d.value);
    if (!isDirectory(dir)) return { unknown: `the directory the server starts in (${server.cwd}) does not exist here` };
  }
  if (!lockFlag) return { dir, file: resolveLock(null, dir) };
  const l = expandVars(lockFlag, { env, cwd });
  if (l.missing.length) return { unknown: `the gate's --lock (${lockFlag}) cannot be resolved here` };
  return { dir, file: follow(dir, l.value) };
}

// Whether a wrapped server is gated the way the lock at `lockPath` expects: the
// gate has to be told this server's name (it then enforces this server's pin and
// no other), and the lock it opens has to be this one.
function gateMismatch(server, lockPath, where) {
  const { gate } = server;
  if (gate.name !== server.name) return gate.name === null ? 'the gate is given no --name' : `the gate enforces the pin of "${gate.name}"`;
  const opens = gateLock(server, gate.lock, where);
  if (opens.unknown) return opens.unknown;
  if (realFile(opens.file) !== realFile(path.resolve(where.cwd, lockPath))) {
    let from = where.cwd;
    try { from = fs.realpathSync(where.cwd); } catch {}
    return `the gate reads another lock: ${gate.lock || path.relative(from, opens.file).replace(/\\/g, '/')}`;
  }
  return null;
}

// The `--lock` a gate in front of `server` needs so that it opens `target`: none
// when the directory it runs in already leads to that lock, else the path from
// that directory, as it physically is.
function lockArgFor(server, target, where, { whenUnknown = null } = {}) {
  const opens = gateLock(server, null, where);
  if (opens.unknown) return whenUnknown;
  const want = realFile(path.resolve(where.cwd, target));
  if (realFile(opens.file) === want) return null;
  return path.relative(opens.dir, want).replace(/\\/g, '/');
}

/**
 * Where each server in a config stands, without starting anything.
 * → [{ name, kind, pinned, gated, strict?, mismatch? }]
 * `gated` says the config routes the server through truecopy-mcp under its own
 * name and against this lock. It is a statement about the config, not about the
 * program a machine finds under that name.
 */
export function mcpStatus({ lockPath = resolveLock(), configPath = DEFAULT_MCP_CONFIG, cwd = process.cwd(), env = process.env, platform = process.platform } = {}) {
  const lock = readLock(lockPath);
  return readMcpConfig(configPath, { platform }).servers.map((s) => {
    const mismatch = s.wrapped ? gateMismatch(s, lockPath, { cwd, env }) : null;
    return {
      name: s.name, kind: s.kind,
      pinned: !!(lock.skills[s.name] && lock.skills[s.name].kind === 'mcp'),
      gated: !!s.wrapped && !mismatch,
      ...(s.wrapped ? { strict: !!s.gate.strict } : {}),
      ...(mismatch ? { mismatch } : {}),
      ...(s.kind === 'invalid' ? { reason: s.reason } : {}),
    };
  });
}

/**
 * Route the config's stdio servers through truecopy-mcp.
 * → { changed, results: [{ name, action, strict?, reason? }] }
 * action: gated | updated | unchanged | skipped
 * By default only pinned servers are gated: the gate drops every tool of a
 * server the lock has never heard of, which is right for a lockdown (`all`) and
 * a surprise for anyone still adopting. `prefix` replaces the command that runs
 * the gate; it must be one `mcp install` can recognise again on the next run.
 *
 * Which lock the gate is pointed at: `lock`, when the caller names one; else the
 * one an existing gate already has; else `lockPath`. The `--lock` is written
 * only when the gate would not find that lock by itself, and as a path from the
 * directory the server starts in, so a server with a `cwd` of its own still
 * reads this project's pins.
 *
 * A server that is already gated keeps the `--strict` it has. A re-run after an
 * upgrade moves the gate to the new release; it must not also turn a strict gate
 * into a lenient one because the flag was not typed again. `mcp uninstall` is
 * how a gate is loosened.
 */
export function gateConfig({ lockPath = resolveLock(), configPath = DEFAULT_MCP_CONFIG, strict = false, all = false, lock: lockFlag = null, prefix = null, version = null, platform = process.platform, cwd = process.cwd(), env = process.env } = {}) {
  if (prefix && !isGatePrefix(prefix, { platform })) {
    throw new Error('--command must run truecopy-mcp itself (by name or absolute path), or reach it through `node <absolute path>/mcp-cli.mjs` or `npx -p @askalf/truecopy`, with no flags of its own');
  }
  const lock = readLock(lockPath);
  const config = readMcpConfig(configPath, { platform });
  const results = [];
  let changed = false;
  for (const s of config.servers) {
    const { name } = s;
    if (s.kind === 'remote') { results.push({ name, action: 'skipped', reason: REMOTE }); continue; }
    if (s.kind !== 'stdio') { results.push({ name, action: 'skipped', reason: `not a server entry: ${s.reason}` }); continue; }
    const pinned = !!(lock.skills[name] && lock.skills[name].kind === 'mcp');
    if (!pinned && !all && !s.wrapped) { results.push({ name, action: 'skipped', reason: 'not pinned (pin it with `truecopy add --mcp`, or gate it anyway with --all)' }); continue; }
    const keep = s.wrapped ? s.gate : null;
    const isStrict = strict || !!keep?.strict;
    const next = wrapLaunch({
      name, command: s.command, args: s.args, strict: isStrict,
      lock: lockFlag !== null ? lockArgFor(s, lockFlag, { cwd, env }, { whenUnknown: lockFlag }) : keep?.lock ?? lockArgFor(s, lockPath, { cwd, env }),
      // npx is a .cmd shim on Windows, which a client cannot spawn directly: there
      // the gate goes behind `cmd /c`, as it does wherever the server already does.
      prefix: prefix || gatePrefix(version, { viaCmd: platform === 'win32' || launchesViaCmd(s.command, s.args) }),
    });
    const same = s.raw.command === next.command && JSON.stringify(s.raw.args || []) === JSON.stringify(next.args);
    if (!same) { s.raw.command = next.command; s.raw.args = next.args; changed = true; }
    results.push({ name, action: same ? 'unchanged' : s.wrapped ? 'updated' : 'gated', strict: isStrict });
  }
  if (changed) writeMcpConfig(config);
  return { changed, results };
}

/** Take the gate back out: every wrapped server gets its own launch back. */
export function ungateConfig({ configPath = DEFAULT_MCP_CONFIG, platform = process.platform } = {}) {
  const config = readMcpConfig(configPath, { platform });
  const results = [];
  let changed = false;
  for (const s of config.servers) {
    if (!s.wrapped) { results.push({ name: s.name, action: 'unchanged' }); continue; }
    s.raw.command = s.command;
    // An entry that had no `args` before it was gated gets none back.
    if (s.args.length) s.raw.args = s.args; else delete s.raw.args;
    changed = true;
    results.push({ name: s.name, action: 'ungated' });
  }
  if (changed) writeMcpConfig(config);
  return { changed, results };
}
