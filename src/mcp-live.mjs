// The MCP side of the lifecycle, from the client config: capture each server a
// config launches, pin what was captured, hold the live server to that pin
// later, and put the runtime gate in front of it. The CLI's `--mcp` flag and its
// `mcp` command are thin wrappers over what is here.
import fs from 'node:fs';
import path from 'node:path';
import { loadSkill, manifestSkill, skillHash } from './skill.mjs';
import { scanSkill, launchRisk } from './scan.mjs';
import { readLock, updateLock, guardPath, resolveLock, DEFAULT_LOCK, LEGACY_LOCK } from './lock.mjs';
import { isSigningKeyName, SIGNING_KEY_ENV } from './sign.mjs';
import { captureServer, buildManifest } from './snapshot.mjs';
import {
  readMcpConfig, writeMcpConfig, writeFileAtomic, resolveLaunch, expandVars, unwrapLaunch, wrapLaunch, isGatePrefix, gatePrefix, gateConcern, unknownLaunchField, VARIABLE as CMD_VARIABLE, newerThan, isAbsolutePath, launchesViaCmd, launchSha256,
  manifestFileName, DEFAULT_MCP_CONFIG, DEFAULT_MANIFEST_DIR,
} from './mcp-config.mjs';
import { partsOf, diffParts, verify, pinSkill } from './index.mjs';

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
  // The client loads that file into the server's environment and truecopy does
  // not: what it started would not be the launch the client runs.
  if (server.raw && server.raw.envFile !== undefined) return { name, status: 'error', error: 'the entry names an envFile, which truecopy does not load: put the variables in env, or capture the server by hand (truecopy snapshot)' };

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
    if (!rel || leavesDir(rel)) return;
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
 * The name of another lock entry that writing `file` would disturb, or null:
 * one whose pinned source is that file, or a skill whose directory the file
 * would land in. Writing server A's manifest there would turn B into a drift
 * nobody asked for.
 *
 * The filesystem is asked, not the spelling: a source reached through a linked
 * directory, a hard link, or another case of the same name on a filesystem
 * that folds case is still the same file.
 */
export function manifestOwner(lock, file, name) {
  const clash = manifestClash(lock, file, name);
  return clash ? clash.owner : null;
}
// → { owner, source, inside }: `inside` when the file is not the source itself
//   but would land in the directory that is.
function manifestClash(lock, file, name) {
  const dest = whereIs(under(process.cwd(), file), { missingDirs: true });
  for (const [owner, entry] of Object.entries(lock.skills || {})) {
    if (owner === name || !entry || typeof entry.source !== 'string') continue;
    const hit = (inside) => ({ owner, source: entry.source, inside });
    // A source that is there is resolved as the whole path it is, however it is
    // spelled (`skills/deploy/`, `.`); only one that is not gets taken apart.
    let src = null;
    try { const real = physical(under(process.cwd(), entry.source)); src = { at: real, real }; }
    catch { src = whereIs(under(process.cwd(), entry.source)); }
    // Nothing on disk to ask about one of them: compare them as written.
    if (!src || !dest) { if (path.resolve(entry.source) === path.resolve(file)) return hit(false); continue; }
    if (src.real === dest.real) return hit(false);
    if (dest.real.startsWith(src.real.replace(/[\\/]$/, '') + path.sep)) return hit(true);
    try { if (fileId(src.real) === fileId(dest.real)) return hit(false); } catch { /* one of them is not there yet */ }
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
  const clash = manifestClash(lock, file, name);
  if (clash) {
    const what = clash.inside ? `${file} would land inside ${clash.source}, the pinned source of "${clash.owner}"` : `${file} is the pinned source of "${clash.owner}"`;
    return `${what}: writing this server's manifest there would turn that pin into a drift. Choose another directory with --manifests`;
  }
  return null;
}

// Where a path leads, for telling whether two are one file: the file itself
// when it is there, else where it would be created.
function leadsTo(p) {
  const abs = under(process.cwd(), p);
  try { return physical(abs); } catch { /* not there */ }
  return whereIs(abs, { missingDirs: true })?.real ?? path.resolve(p);
}
function sameFile(a, b) {
  const x = leadsTo(a), y = leadsTo(b);
  if (process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y) return true;
  try { return fileId(x) === fileId(y); } catch { return false; }
}
// Whether `raw` is what a capture of server `name` looks like on disk: the
// object buildManifest writes, under that name, with nothing in it a capture
// cannot hold. This is narrower than what truecopy reads as a manifest on
// purpose: `["buy milk"]` is a manifest to the importer, and so is
// `{"name":"workshop","tools":["hammer","saw"]}`, and both are somebody's list.
const isObject = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const CAPTURE_FIELDS = {
  name: (v, name) => v === name,
  tools: (v) => Array.isArray(v) && v.every(isObject),          // captureServer refuses any other tool
  instructions: (v) => typeof v === 'string' && v !== '',       // left out when the server sends none
  launchSha256: (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v),
};
function isCaptureOf(raw, name) {
  let j;
  try { j = JSON.parse(raw); } catch { return false; }
  return isObject(j) && typeof name === 'string' && 'name' in j && 'tools' in j
    && Object.keys(j).every((k) => Object.hasOwn(CAPTURE_FIELDS, k) && CAPTURE_FIELDS[k](j[k], name));
}
// Why a manifest must not be written at `file`, or null. Two things besides
// another pin's source (pinConflict) are not a manifest's to replace:
//  - a file this very operation runs on: the lock, its guard, the client
//    config. A server named `lock` and `--manifests` pointing at the lock's
//    directory would otherwise put a manifest where the lock is;
//  - whatever is already there and is not this run's: `ours(text)` says
//    whether it is, and `what` names what would have been.
function notReplaceable(file, reserved, { ours, what }) {
  for (const r of reserved) {
    if (sameFile(file, r.path)) return `${file} is ${r.what}: a manifest is not written over it. Choose another directory with --manifests, or rename the server in the config`;
  }
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e && e.code === 'ENOENT') return null; return `${file} is there and cannot be read (${e && e.code || 'error'}): add --mcp does not replace it`; }
  if (ours(raw)) return null;
  return `${file} is there and is not ${what}: add --mcp does not replace it. Remove it, or choose another directory with --manifests`;
}

// Where the new bytes of a manifest wait while the old ones are still pinned.
// `~` is a character no manifest file name has (manifestFileName), so this can
// never be another server's manifest.
const stagedPath = (file, hash) => `${file.replace(/\.json$/i, '')}~${hash.slice(0, 12)}.json`;
// Whether `file` holds something other than `body`. A file that is not there holds nothing else.
function holdsOther(file, body) {
  try { return !fs.readFileSync(file).equals(Buffer.from(body)); }
  catch (e) { if (e && e.code === 'ENOENT') return false; throw e; }
}
const STALE = Symbol('the file changed since it was looked at');

/**
 * Pin a newly captured manifest and put it in place at `file`.
 * → what pinSkill returns: { ok, name, hash, source, ... } or { ok: false, reason, why }
 *
 * The capture is scanned, hashed and signed from memory, and a file is written
 * only inside a lock update, after the lock has been checked for a conflict. So
 * another command cannot pin bytes that are only provisional, two `add --mcp`
 * runs cannot pin one run's hash over the other's file, and a signing key that
 * fails to load leaves the old manifest untouched.
 *
 * No step replaces or removes bytes a pin still points at, so a run that is cut
 * off, at any point, leaves a lock that verifies:
 *  - when `file` is not there, or already holds these bytes, it is written (if
 *    at all) and pinned in one lock update;
 *  - when it holds other bytes, the new ones go to a file of their own next to
 *    it and the pin is moved there; only then is `file` replaced and the pin
 *    moved back. The extra file is removed last, by the run that pinned it,
 *    while the lock is still held and only if no entry in it leads to that
 *    file, however the entry spells it.
 */
export function pinManifest(file, manifest, { lockPath = resolveLock(), sign = false, force = false, name, reserved = [] } = {}) {
  const body = JSON.stringify(manifest, null, 2) + '\n';
  const skillAt = (source) => manifestSkill(JSON.parse(body), source);
  const opts = { lockPath, sign, force, name };
  const staged = stagedPath(file, skillHash(skillAt(file)));
  const kept = [{ path: lockPath, what: 'the lock' }, { path: guardPath(lockPath), what: 'the lock\'s guard' }, ...reserved];
  // Everything that speaks against writing at `at`, asked of the lock as it is.
  // `file` may hold an earlier capture of this server and nothing else; the
  // extra file may hold these very bytes, left by a run that was cut off.
  const refusal = (lock, at) => pinConflict(lock, at, name) || notReplaceable(at, kept, at === staged
    ? { ours: (raw) => raw === body, what: 'what this run would put there' }
    : { ours: (raw) => isCaptureOf(raw, name ?? manifest.name), what: `a capture of "${name ?? manifest.name}"` });
  // Looked for before anything else, so the common refusals cost nothing; the
  // answers that count are the ones given again inside the lock update.
  refuseSymlinks(file);
  const early = readLock(lockPath);
  // (The extra file is asked about only on the way that uses it.)
  const conflict = refusal(early, file);
  if (conflict) return { ok: false, reason: 'refused', why: conflict };

  // A pin that an earlier run left on the extra file is finished the long way
  // as well, so that file is taken care of by a run that pins it itself.
  if (!holdsOther(file, body) && early.skills[name]?.source !== staged) {
    const r = pinSkill(skillAt(file), {
      ...opts,
      // Decided out here, checked in there: a file that got other bytes in the
      // meantime may be what a pin points at by now, and goes the long way.
      check: (lock) => refusal(lock, file) || (holdsOther(file, body) ? STALE : null),
      publish: () => {
        refuseSymlinks(file);
        if (fs.existsSync(file)) return null;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        writeFileAtomic(file, body);
        return () => fs.unlinkSync(file);
      },
    });
    if (r.why !== STALE) return r.ok ? { ...r, source: file } : r;
  }

  const first = pinSkill(skillAt(staged), {
    ...opts,
    check: (lock) => refusal(lock, file) || refusal(lock, staged),
    publish: () => {
      refuseSymlinks(staged);
      if (!holdsOther(staged, body) && fs.existsSync(staged)) return null;   // left by a run that was cut off
      fs.mkdirSync(path.dirname(staged), { recursive: true });
      writeFileAtomic(staged, body);
      return () => fs.unlinkSync(staged);
    },
  });
  if (!first.ok) return first;
  // The pin now holds the new bytes at `staged`, and nothing points at `file`.
  let source = staged;
  updateLock(lockPath, (lock, ctx) => {
    const entry = lock.skills[name];
    const mine = !!entry && entry.source === staged && entry.hash === first.hash;
    // Pinned again since, by whatever command and under whatever spelling of
    // the path: what is in the lock stands, and the file is no longer this
    // run's to remove.
    if (!mine) return ctx.skip();
    // The file was taken by another pin since, or is no longer a manifest:
    // this pin stays where it is.
    if (refusal(lock, file)) return ctx.skip();
    refuseSymlinks(file);
    writeFileAtomic(file, body);
    entry.source = source = file;
    // Once the lock that says so is written, not before, and only when no
    // entry at all leads to the file: this server's own has just moved off it,
    // so none is left out of the question. The guard is still held, so no
    // other command can pin the file between the question and the removal.
    ctx.after(() => { if (!manifestClash(lock, staged) && !holdsOther(staged, body)) { try { fs.unlinkSync(staged); } catch { /* already gone */ } } });
  });
  return { ...first, source };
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

// ── Which file a path leads to ──────────────────────────────────────────────
// A gate is handed `--lock=<path>` and a directory to start in, and the file it
// reads is whatever the filesystem makes of the two. `api/../truecopy.lock` is
// the parent of wherever `api` leads, and `missing/../truecopy.lock` is no file
// at all. So nothing below goes through path.resolve, path.join or
// path.normalize, which settle `..` on paper: a path is put together as
// directory + separator + the text as written, and the filesystem follows it.
const under = (dir, p) => (path.isAbsolute(p) ? p : `${dir}${path.sep}${p}`);
const physical = (p) => fs.realpathSync.native(p);
// Follow a path the config wrote, from `dir`, one name at a time, and stop at
// the first link. A link can lead somewhere else for every process that
// follows it (`/proc/self/cwd` is the directory of whoever asks), so what this
// process finds behind one says nothing about what the gate will find there,
// and neither does where the whole path ends up: `link/../../x` can come out
// at the same file from here and at another from the gate. Each name is looked
// at before the next is used, `..` included: the parent of a directory that
// was reached without a link is known without asking.
// → { at }: the path with no link in it (the last name may not exist yet)
//   { link: where } | { missing: where } | { loose: why }
// `dir` is a physical directory.
function followPlainly(dir, p) {
  let at = dir, rest = p;
  if (path.isAbsolute(p)) {
    const { root } = path.parse(p);
    // `\x` on Windows is on whichever drive the process is on.
    if (process.platform === 'win32' && !/^[A-Za-z]:[\\/]$/.test(root) && !root.startsWith('\\\\')) return { loose: 'it names no drive, so which drive it is on depends on the process that follows it' };
    at = root; rest = p.slice(root.length);
  }
  let isDir = true;
  for (const name of rest.split(path.sep === '\\' ? /[\\/]+/ : /\/+/)) {
    if (!name) continue;
    if (!isDir) return { missing: at };              // a name below something that is not a directory
    if (name === '.') continue;
    if (name === '..') { at = path.dirname(at); continue; }
    const next = at.endsWith(path.sep) || (path.sep === '\\' && at.endsWith('/')) ? at + name : at + path.sep + name;
    let st;
    try { st = fs.lstatSync(next); } catch { return { missing: next }; }
    if (st.isSymbolicLink()) return { link: next };
    isDir = st.isDirectory();
    at = next;
  }
  return { at };
}
// A value the client fills in from its own environment is not known here.
// `${workspaceFolder}` is the directory the client was opened in, which is
// taken to be this one throughout.
const namesVariable = (text) => String(text).replace(/\$\{workspaceFolder\}/g, '').includes('${');
const VARIABLE = 'names a variable, and its value is whatever the client\'s environment holds';
const THROUGH_LINK = 'is reached through a link, and where a link leads can depend on the process that follows it';
function physicalDir(p) {
  const real = physical(p);
  if (!fs.statSync(real).isDirectory()) throw new Error(`${p} is not a directory`);
  return real;
}
// What two paths share exactly when they lead to one file.
function fileId(p) {
  const st = fs.statSync(p, { bigint: true });
  return st.ino ? `${st.dev}:${st.ino}` : physical(p);
}
// Whether a relative path climbs out of the directory it is relative to.
const leavesDir = (rel) => rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);

// Where a file is, or will be once it is written.
// → { at, real }: `at` is its name inside the physical directory that holds it,
//   `real` is the file that name leads to (itself, unless it is a link).
// → null when the directory that would hold it is not there, or the name is a
//   link to nothing. With `missingDirs`, directories that are not there yet are
//   taken as they will be created: below the nearest one that exists.
function whereIs(p, { missingDirs = false } = {}) {
  const split = (q) => {
    const cut = Math.max(q.lastIndexOf('/'), path.sep === '\\' ? q.lastIndexOf('\\') : -1);
    let dir = cut < 0 ? '.' : q.slice(0, cut) || path.sep;
    if (/^[A-Za-z]:$/.test(dir)) dir += path.sep;
    return { dir, base: q.slice(cut + 1) };
  };
  const named = (base) => !!base && base !== '.' && base !== '..';
  let { dir, base } = split(p);
  if (!named(base)) return null;
  const tail = [base];
  for (;;) {
    let real = null;
    try { real = physicalDir(dir); } catch { /* not a directory here */ }
    if (real !== null) {
      const at = [real.replace(/[\\/]$/, ''), ...tail].join(path.sep);
      if (tail.length > 1) return { at, real: at };
      try { return { at, real: physical(at) }; } catch { /* not there, or a link to nothing */ }
      try { if (fs.lstatSync(at).isSymbolicLink()) return null; } catch { /* not there */ }
      return { at, real: at };
    }
    if (!missingDirs) return null;
    // Something that is there and is not a directory (a file, a dangling link)
    // holds nothing; only a name with nothing behind it can still be created.
    try { fs.lstatSync(dir); return null; } catch { /* not there at all */ }
    const up = split(dir);
    if (!named(up.base) || up.dir === dir) return null;
    tail.unshift(up.base);
    dir = up.dir;
  }
}

// The directory the gate in front of a server starts in: where the client
// starts the server. That is the server's `cwd` when the config sets one, else
// the directory the client was opened in (taken to be the one truecopy runs
// in). → { dir } as it physically is, or { unknown: why }. A directory that
// cannot be found here is an answer of its own, never a guess.
function gateDir(server, { cwd, env }) {
  let dir;
  try { dir = physicalDir(cwd); } catch { return { unknown: `the working directory (${cwd}) cannot be resolved` }; }
  if (!server.cwd) return { dir };
  const what = `the directory the server starts in (${server.cwd})`;
  if (namesVariable(server.cwd)) return { unknown: `${what} ${VARIABLE}` };
  const d = expandVars(server.cwd, { env, cwd });
  if (d.missing.length) return { unknown: `${what} cannot be resolved here` };
  const w = followPlainly(dir, d.value);
  if (w.link) return { unknown: `${what} ${THROUGH_LINK}` };
  if (w.loose) return { unknown: `${what} cannot be placed: ${w.loose}` };
  try { if (!w.missing) return { dir: physicalDir(w.at) }; } catch { /* not a directory */ }
  return { unknown: `${what} does not exist here` };
}

// The lock the gate in front of a server opens, as a path to hand the
// filesystem: its `--lock` taken from the directory it starts in, or with none,
// that directory's default lock, found the way resolveLock finds it.
// → { dir, file, written } or { unknown: why }; `written` is the path as the
//   config has it, relative to `dir` unless it is absolute.
function gateOpens(server, lockFlag, where) {
  const g = gateDir(server, where);
  if (g.unknown) return g;
  if (lockFlag) {
    if (namesVariable(lockFlag)) return { unknown: `the gate's --lock (${lockFlag}) ${VARIABLE}` };
    const l = expandVars(lockFlag, where);
    if (l.missing.length) return { unknown: `the gate's --lock (${lockFlag}) cannot be resolved here` };
    return { dir: g.dir, file: under(g.dir, l.value), written: l.value };
  }
  const found = [DEFAULT_LOCK, LEGACY_LOCK].find((n) => fs.existsSync(under(g.dir, n))) || DEFAULT_LOCK;
  return { dir: g.dir, file: under(g.dir, found), written: found };
}

// Why a wrapped server is not gated the way the lock at `lockPath` expects, or
// null. All of this has to hold:
//  - the gate is told this server's name, so it enforces this server's pin;
//  - it is a gate that enforces what this release pins, and the entry's `env`
//    does not decide what runs as the gate (gateConcern);
//  - every program on the way to it is one the config cannot point into the
//    checkout: a bare name, or an absolute path the person running the check
//    named themselves (`trusted`), written the way the filesystem spells it.
//    An absolute path proves nothing by being absolute:
//    `/proc/self/cwd/mcp-cli.mjs` is a file in the working tree, and a
//    different one for a gate that starts in another directory;
//  - the file it opens is the very lock being checked: both are opened here,
//    each from its own starting directory, and compared as files. A lock that
//    cannot be opened is a mismatch, whichever side it is on;
//  - the directory it starts in and the lock it opens are reached without
//    passing a link, for the same reason: this process follows the link from
//    where it stands, the gate from where it starts.
function gateMismatch(server, lockPath, where, { trusted = [], platform = process.platform } = {}) {
  const { gate } = server;
  // Before the comparison: a client that fills variables into arguments hands
  // the gate another name than the one written, whatever the entry is called.
  if (gate.name !== null && gate.name.includes('${')) return 'the gate\'s --name names a variable the client fills in, so which pin it enforces cannot be told from here';
  if (gate.name !== server.name) return gate.name === null ? 'the gate is given no --name' : `the gate enforces the pin of "${gate.name}"`;
  const field = unknownLaunchField(server.raw);
  if (field === 'envFile') return 'the entry names an envFile: the client loads it into the gate\'s environment, and truecopy does not read it';
  if (field !== null) return `the entry sets ${JSON.stringify(field)}, a field truecopy does not know: a client may read it as part of how the gate is started`;
  const concern = gateConcern(gate, server.raw && server.raw.env);
  if (concern) return concern;
  const opens = gateOpens(server, gate.lock, where);
  if (opens.unknown) return opens.unknown;
  const reach = unvouchedProgram(gate.programs || [], opens.dir, { trusted, platform, cwd: where.cwd });
  if (reach) return reach;
  let base, want, got;
  try { base = physicalDir(where.cwd); want = fileId(under(base, lockPath)); }
  catch { return `there is no lock at ${lockPath} to hold the gate to`; }
  const lockIs = gate.lock ? `the gate's --lock (${gate.lock})` : `the lock the gate finds (${opens.written})`;
  const w = followPlainly(opens.dir, opens.written);
  if (w.link) return `${lockIs} ${THROUGH_LINK}`;
  if (w.loose) return `${lockIs} cannot be placed: ${w.loose}`;
  // The path as written is opened too: that is what the gate does with it, and
  // `truecopy.lock/` is not something it can open.
  try { if (w.missing) throw new Error('not there'); got = fileId(w.at); if (fileId(opens.file) !== got) throw new Error('not the same file'); }
  catch { return gate.lock ? `the gate's --lock (${gate.lock}) is not a file it can open from the directory it starts in` : 'the gate finds no lock in the directory it starts in'; }
  if (got !== want) return `the gate reads another lock: ${gate.lock || path.relative(base, physical(opens.file)).split(path.sep).join('/')}`;
  return null;
}

// Why one of the programs on the way to the gate is not one to vouch for, or
// null. `dir` is the directory the gate starts in.
//
// A trusted path is taken from where this process stands, since the person
// running it named it. The path in the config is held to that one as text: it
// has to be the spelling the filesystem itself gives the trusted file. Any
// other spelling that leads there from here (a link in the checkout,
// `/proc/self/cwd/...`) can lead somewhere else from the directory the gate
// starts in, so being the same file here is not enough.
function unvouchedProgram(programs, dir, { trusted, platform, cwd }) {
  const fold = (t) => (platform === 'win32' ? t.toLowerCase() : t);
  const named = new Set();
  for (const t of trusted) { try { named.add(fold(physical(under(physicalDir(cwd), t)))); } catch { /* not a file here: it names nothing */ } }
  for (const program of programs) {
    if (isAbsolutePath(program, platform)) {
      if (named.has(fold(program))) continue;
      let real = null;
      try { real = physical(program); } catch { /* not on this machine */ }
      if (real !== null && named.has(fold(real))) return `the gate is reached through ${program}, which leads to the trusted ${real} from here and may not from where the gate starts: write the path as ${real}`;
      return `the gate is reached through ${program}: an absolute path counts only when it is named with --trust-gate`;
    } else if (platform === 'win32') {
      // Windows looks for a bare name in the directory a process starts in
      // before it looks at PATH, and that directory is in the checkout.
      const shadow = ['', '.exe', '.com', '.cmd', '.bat'].map((ext) => `${program}${ext}`).find((f) => fs.existsSync(under(dir, f)));
      if (shadow) return `${shadow} in the directory the gate starts in is what Windows runs for ${program}`;
    }
  }
  return null;
}

// The `--lock` a gate in front of `server` needs so that it opens `target`.
// → { arg }: null when the directory it starts in already leads to that lock,
//   else the path from that directory to the lock, both as they physically are.
// → { unknown: why } when either cannot be found here.
function lockArgFor(server, target, where) {
  const g = gateDir(server, where);
  if (g.unknown) return g;
  const want = whereIs(under(physicalDir(where.cwd), target));
  if (!want) return { unknown: `${target} is not in a directory that exists here` };
  const byDefault = whereIs(gateOpens(server, null, where).file);
  if (byDefault && byDefault.real === want.real) return { arg: null };
  return { arg: path.relative(g.dir, want.at).split(path.sep).join('/') };
}

/**
 * Where each server in a config stands, without starting anything.
 * → [{ name, kind, pinned, gated, strict?, mismatch? }]
 * `gated` says the config routes the server through truecopy-mcp under its own
 * name and against this lock. It is a statement about the config, not about the
 * program a machine finds under that name. `trusted` lists the absolute paths
 * the caller vouches for; a gate reached through any other absolute path is
 * not counted.
 */
export function mcpStatus({ lockPath = resolveLock(), configPath = DEFAULT_MCP_CONFIG, cwd = process.cwd(), env = process.env, platform = process.platform, trusted = [] } = {}) {
  const lock = readLock(lockPath);
  return readMcpConfig(configPath, { platform }).servers.map((s) => {
    const mismatch = s.wrapped ? gateMismatch(s, lockPath, { cwd, env }, { trusted, platform }) : null;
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
 * `note` on a result says why `mcp status` will not count that gate, when it
 * will not.
 * By default only pinned servers are gated: the gate drops every tool of a
 * server the lock has never heard of, which is right for a lockdown (`all`) and
 * a surprise for anyone still adopting. `prefix` replaces the command that runs
 * the gate; it must be one `mcp install` can recognise again on the next run.
 *
 * Which lock the gate is pointed at: `lock`, when the caller names one; else the
 * one an existing gate already has; else `lockPath`. The `--lock` is written
 * only when the gate would not find that lock by itself, and as a path from the
 * directory the server starts in, so a server with a `cwd` of its own still
 * reads this project's pins. Both ends are taken as they physically are. When
 * one of them cannot be found on this machine the server is left as it is,
 * with the reason: a `--lock` that was guessed is a gate reading the wrong pins.
 *
 * A server that is already gated keeps the `--strict` it has. A re-run after an
 * upgrade moves the gate to the new release (and leaves alone one already pinned
 * to a later release); it must not also turn a strict gate into a lenient one
 * because the flag was not typed again. `mcp uninstall` is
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
    // Asked first, and of every server: a gate is not written, or rewritten,
    // in front of a server whose starting directory cannot be vouched for.
    const start = gateDir(s, { cwd, env });
    if (start.unknown) { results.push({ name, action: 'skipped', reason: `${start.unknown}, so the lock its gate would read cannot be worked out` }); continue; }
    const isStrict = strict || !!keep?.strict;
    let lockArg = keep?.lock ?? null;
    if (lockFlag !== null || lockArg === null) {
      const found = lockArgFor(s, lockFlag !== null ? lockFlag : lockPath, { cwd, env });
      if (found.unknown) { results.push({ name, action: 'skipped', reason: `${found.unknown}, so the lock its gate would read cannot be worked out` }); continue; }
      lockArg = found.arg;
    }
    // A gate already pinned to a later release than this one stays there: a
    // re-run moves a gate forward, never back to whatever ran the command.
    const release = keep?.version && version && newerThan(keep.version, version) ? keep.version : version;
    const next = wrapLaunch({
      name, command: s.command, args: s.args, strict: isStrict, lock: lockArg,
      // npx is a .cmd shim on Windows, which a client cannot spawn directly: there
      // the gate goes behind `cmd /c`, as it does wherever the server already does.
      prefix: prefix || gatePrefix(release, { viaCmd: platform === 'win32' || launchesViaCmd(s.command, s.args) }),
    });
    const same = s.raw.command === next.command && JSON.stringify(s.raw.args || []) === JSON.stringify(next.args);
    const written = unwrapLaunch(next.command, next.args, { platform });
    // Both decided before anything is changed. What is written has to read back
    // as a gate for this server in front of this launch: everything below, and
    // everything mcp status says later, is asked of that reading.
    const readsBack = written.wrapped && written.gate.name === name && written.command === s.command
      && JSON.stringify(written.args) === JSON.stringify(s.args);
    if (!readsBack) {
      results.push({ name, action: 'skipped', reason: name === ''
        ? 'the server has no name, so a gate cannot be told which pin to hold it to'
        : 'the gate this would write does not read back as a gate for this server, so the entry is left as it is' });
      continue;
    }
    // Behind `cmd /c` an argument that was plain data to the server becomes
    // syntax to cmd: an `&` in it would start a second command, outside the
    // gate, that no capture ever ran.
    if (!same && written.gate.cmdSyntax) {
      const { at, char } = written.gate.cmdSyntax;
      // Named by its place in the entry as it stands, never quoted: it may hold a credential.
      const own = at - [next.command, ...next.args].indexOf('--') - 1;
      const where = own > 0 ? `argument ${own} of the server` : own === 0 ? 'the server\'s command' : 'the server\'s name or the lock path';
      const why = char === CMD_VARIABLE
        ? `${where} names a variable the client fills in before cmd reads the line, and what cmd would make of its value cannot be told from here`
        : `cmd would read the ${char} in ${where} as syntax of its own`;
      results.push({ name, action: 'skipped', reason: `the gate would run behind cmd, and ${why}. Use --command with a gate that needs no cmd, such as node with the absolute path of mcp-cli.mjs` });
      continue;
    }
    if (!same) { s.raw.command = next.command; s.raw.args = next.args; changed = true; }
    // The gate as it now stands in the config, held to everything status holds
    // it to, against the lock this run was pointed at.
    const note = gateMismatch({ ...s, gate: written.gate }, lockFlag !== null ? lockFlag : lockPath, { cwd, env }, { platform });
    results.push({ name, action: same ? 'unchanged' : s.wrapped ? 'updated' : 'gated', strict: isStrict, ...(note ? { note } : {}) });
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
