// The MCP side of the lifecycle, from the client config: capture each server a
// config launches, pin what was captured, hold the live server to that pin
// later, and put the runtime gate in front of it. The CLI's `--mcp` flag and its
// `mcp` command are thin wrappers over what is here.
import fs from 'node:fs';
import path from 'node:path';
import { loadSkill, manifestSkill, skillHash } from './skill.mjs';
import { scanSkill, launchRisk } from './scan.mjs';
import { readLock, resolveLock } from './lock.mjs';
import { captureServer, buildManifest } from './snapshot.mjs';
import {
  readMcpConfig, writeMcpConfig, resolveLaunch, wrapLaunch, unwrapLaunch, gatePrefix, launchesViaCmd, launchSha256,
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
  if (launch.missing.length) return { name, status: 'error', error: `the config needs ${launch.missing.map((m) => '${' + m + '}').join(', ')}, which ${launch.missing.length > 1 ? 'are' : 'is'} not set here` };
  onLaunch?.(server);
  let capture;
  try { capture = await captureServer({ command: launch.command, args: launch.args, env: launch.env, cwd: launch.cwd, timeoutMs, clientVersion }); }
  catch (e) { return { name, status: 'error', error: e && e.message || String(e) }; }
  const manifest = buildManifest({ name, capture, launchSha256: launchSha256(server) });
  return { name, status: 'captured', manifest, skill: manifestSkill(manifest, source || name) };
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
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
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
export async function verifyLive({ lockPath = resolveLock(), configPath = DEFAULT_MCP_CONFIG, strict = false, trustPath, requireSigned = false, verified = null, timeoutMs, clientVersion, onLaunch } = {}) {
  const lock = readLock(lockPath, { mustExist: true });
  const { servers } = readMcpConfig(configPath);
  // Which lock entries verify. The CLI has just run this check and passes its result in.
  const lockStatus = verified || new Map(verify({ lockPath, trustPath, requireSigned }).results.map((r) => [r.name, r.status]));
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

// Whether a wrapped server is gated the way the lock at `lockPath` expects: the
// gate has to be told this server's name (it then enforces this server's pin and
// no other), and when it is pointed at a lock, that has to be this one.
function gateMismatch(server, lockPath) {
  const { gate } = server;
  if (gate.name !== server.name) return gate.name === null ? 'the gate is given no --name' : `the gate enforces the pin of "${gate.name}"`;
  if (gate.lock && path.resolve(gate.lock) !== path.resolve(lockPath)) return `the gate reads another lock: ${gate.lock}`;
  return null;
}

/**
 * Where each server in a config stands, without starting anything.
 * → [{ name, kind, pinned, gated, strict?, mismatch? }]
 * `gated` says the config routes the server through truecopy-mcp under its own
 * name and against this lock. It is a statement about the config, not about the
 * program a machine finds under that name.
 */
export function mcpStatus({ lockPath = resolveLock(), configPath = DEFAULT_MCP_CONFIG } = {}) {
  const lock = readLock(lockPath);
  return readMcpConfig(configPath).servers.map((s) => {
    const mismatch = s.wrapped ? gateMismatch(s, lockPath) : null;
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
 * A server that is already gated keeps the `--strict` and `--lock` it has. A
 * re-run after an upgrade moves the gate to the new release; it must not also
 * turn a strict gate into a lenient one because the flag was not typed again.
 * `mcp uninstall` is how a gate is loosened.
 */
export function gateConfig({ lockPath = resolveLock(), configPath = DEFAULT_MCP_CONFIG, strict = false, all = false, lock: lockFlag = null, prefix = null, version = null, platform = process.platform } = {}) {
  if (prefix && !(prefix.length && unwrapLaunch(prefix[0], [...prefix.slice(1), '--', 'x']).wrapped)) {
    throw new Error('--command must run truecopy-mcp itself (by name or absolute path), or reach it through node or `npx -p @askalf/truecopy`');
  }
  const lock = readLock(lockPath);
  const config = readMcpConfig(configPath);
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
      name, command: s.command, args: s.args, strict: isStrict, lock: lockFlag ?? keep?.lock ?? null,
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
export function ungateConfig({ configPath = DEFAULT_MCP_CONFIG } = {}) {
  const config = readMcpConfig(configPath);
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
