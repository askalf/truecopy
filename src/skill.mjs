// Resolve a skill SOURCE (a path) into a canonical, hashable representation.
// Three shapes a vetted thing comes in:
//   - an MCP manifest  (.json with a `tools` array)  → identity = the tool set
//   - a skill directory (SKILL.md + files)           → identity = a manifest of per-file hashes
//   - a single file     (e.g. a SKILL.md)            → identity = its bytes
// `hashInput` is what we hash (the identity); `scanTargets` is what we poison-scan.
import fs from 'node:fs';
import path from 'node:path';
import { sha256, canonicalJson } from './hash.mjs';

// Scan everything that ISN'T known-binary, rather than an allowlist of "text"
// extensions — a poisoned prompt hides just as well in a `.bin`/`.dat`/`.mdx`
// file, a Dockerfile, a Makefile, or an extension-less script. Executable code
// formats (wasm/so/dll/exe/…) are NOT on this skip-list: they're loaded+run, can
// carry readable injection/exfil strings, and an attacker will pick exactly the
// extension the scanner ignores — so we scan their text (best-effort) too.
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|tiff?|pdf|zip|gz|tgz|bz2|xz|7z|rar|woff2?|ttf|otf|eot|mp[34]|wav|ogg|webm|mov|avi|mkv|flac)$/i;

// Decode a file to text for SCANNING (not hashing — hashing always uses raw
// bytes). Handles UTF-16 LE/BE by BOM, so an injection encoded as UTF-16 in a
// .md/.txt can't slip past a naive utf8 read (which would mangle it to U+FFFD).
function decodeForScan(buf) {
  // swap16() needs an even-length buffer AND mutates in place — so copy + trim to
  // even first. And never let a decode edge case throw: a scanner that crashes on
  // a crafted file is itself a bypass (the scan is skipped / errors out).
  const swap16 = (b) => Buffer.from(b.length % 2 ? b.subarray(0, b.length - 1) : b).swap16();
  try {
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.toString('utf16le');
    if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return swap16(buf).toString('utf16le');
    // Heuristic: lots of NUL bytes among ASCII ⇒ likely UTF-16 without a BOM.
    let nul = 0; const cap = Math.min(buf.length, 4096);
    for (let i = 0; i < cap; i++) if (buf[i] === 0) nul++;
    if (cap > 0 && nul / cap > 0.2) {
      const le = (buf.length >= 2 && buf[1] === 0) ? buf : swap16(buf);
      return le.toString('utf16le');
    }
    return buf.toString('utf8');
  } catch { return buf.toString('latin1'); } // byte-preserving best-effort; never throw
}
// node_modules is bundled runtime code that actually loads — it must be hashed
// AND scanned; only VCS/canon metadata is outside the trust boundary.
const SKIP_DIR = /(^|[\\/])(\.git|\.canon)([\\/]|$)/;

// Resolve a symlink Dirent. A symlink is NEITHER isFile() nor isDirectory() (both
// are lstat-based), so it must be handled explicitly or it's silently skipped —
// leaving its content unhashed and unscanned (a poisoned file behind a symlink
// would pin "clean" and a target repoint would never register as drift).
//   - a symlink that stays INSIDE the skill root and resolves to a regular FILE is
//     FOLLOWED: its target bytes are hashed + scanned like a normal file, so a
//     repoint to different content is drift.
//   - an ESCAPING / directory / broken symlink is recorded by its target STRING
//     (presence + target pinned → repoint is drift) but never read or traversed —
//     that avoids reading arbitrary host files while scanning an untrusted skill,
//     and directory-symlink cycles. Its target path still lands in the scan text,
//     so a link pointing at a sensitive path is surfaced.
function resolveLink(full, root) {
  let link = '(unresolvable symlink)';
  try { link = fs.readlinkSync(full); } catch {}
  let real = null, st = null;
  try { real = fs.realpathSync(full); } catch {}
  try { st = fs.statSync(full); } catch {} // follows; throws on a broken link
  const inside = real && (real === root || real.startsWith(root + path.sep));
  return (inside && st && st.isFile()) ? { full, link: null } : { full, link };
}

// `root` is the realpath'd skill dir, so the inside/escape test is symlink-safe.
function walk(dir, root, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (SKIP_DIR.test(full)) continue;
    if (e.isDirectory()) walk(full, root, out);
    else if (e.isFile()) out.push({ full, link: null });
    else if (e.isSymbolicLink()) out.push(resolveLink(full, root));
  }
  return out;
}

// `ignore`: files to leave out of the walk, by path.
function loadSkillDir(source, { ignore = [] } = {}) {
  // Walk from the realpath so the symlink escape check has a canonical root; the
  // stored paths stay relative, so this doesn't change a normal skill's identity.
  let root; try { root = fs.realpathSync(source); } catch { root = path.resolve(source); }
  // Sort by the PORTABLE forward-slash relative path, not the native full path.
  // Array order goes into hashInput, and native paths collate by separator: '\'
  // (0x5C) sorts after digits while '/' (0x2F) sorts before them, so sibling dirs
  // where one name prefixes another ('lib/' vs 'lib2/') flip order on Windows vs
  // POSIX — the SAME bytes then hash differently across OSes, and a committed lock
  // verifies `drifted` (with an empty parts diff) on the other machine. Sorting the
  // relative path makes the identity separator-independent; POSIX hashes are
  // unchanged (their native path already == the relative path), Windows now matches.
  const left = new Set();
  for (const p of ignore) {
    // Named through its directory as it physically is, the way the walk names files.
    try { left.add(path.join(fs.realpathSync(path.dirname(path.resolve(p))), path.basename(p))); } catch { /* no such directory: nothing to leave out */ }
  }
  const files = walk(root, root)
    .filter(({ full }) => !left.has(full))
    .map(({ full, link }) => ({ full, link, path: path.relative(root, full).replace(/\\/g, '/') }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const entries = files.map(({ full, link, path: rel }) => ({
    path: rel,
    // followed file (link null) → hashed by CONTENT; a non-followed symlink →
    // hashed by its TARGET STRING, so a repoint is drift without traversal.
    hash: link === null ? sha256(fs.readFileSync(full)) : sha256('symlink\0' + link),
  }));
  // scan every non-binary file — that's where poisoned prompts hide, and an
  // attacker will pick whatever extension the scanner ignores. A non-followed
  // symlink contributes its target path (a link to ~/.ssh/id_rsa is surfaced),
  // not target content (which was deliberately not read).
  // Kept per-file (path + text) so a caller can re-scan a SUBSET of the skill —
  // per-file acceptance granularity needs "does everything except these reviewed
  // files scan clean?" on exactly the text the full scan saw. The scan target
  // stays the single joined blob, so verdicts and findings are unchanged.
  const scanPieces = files
    .filter(({ full, link }) => (link !== null) || !BINARY_EXT.test(full))
    .map(({ full, link, path: rel }) => ({ path: rel, text: (link === null) ? decodeForScan(fs.readFileSync(full)) : `symlink ${rel} -> ${link}` }));
  return {
    source, kind: 'skill', name: path.basename(source.replace(/[\\/]$/, '')),
    files: entries, hashInput: canonicalJson(entries), scanPieces,
    scanTargets: [{ name: path.basename(source), description: joinScanText(scanPieces) }],
  };
}

// Files are scanned as ONE blob, but a detector pattern must never match ACROSS
// two files. Injection patterns use `\s+` (which spans newlines) and gaps like
// `[^.]{0,20}` (which exclude only `.`), so joining with a bare newline let a file
// ending "...ignore all previous" and the next one starting "instructions..."
// produce a poison verdict for a phrase present in NEITHER file (#84) -- and the
// order that made them adjacent is just alphabetical path sort, so the "detection"
// was an artifact of concatenation, not something in the skill.
//
// A period-bearing sentinel breaks both constructs at the file boundary while
// leaving WITHIN-file matching untouched, so legitimately line-wrapped prose
// ("ignore all previous\ninstructions" inside one file) still flags. Bounding the
// patterns against newlines instead would have introduced false NEGATIVES on
// exactly that wrapped-prose case.
//
// Identity is unaffected: skill hashes derive from `hashInput`/`files`, never from
// this text. Any site that re-scans a SUBSET of pieces MUST use this same join, or
// the subset sees different text than the full scan did.
export const PIECE_JOIN = '\n.\n';
export const joinScanText = (pieces) => (pieces || []).map((p) => p.text).join(PIECE_JOIN);

/** The lock part that holds the hash of an MCP server's `instructions`. */
export const INSTRUCTIONS_PART = '(instructions)';
// The names in a pin's parts map that are not tools. A tool that takes one of
// them is given no part of its own and is never vetted: the slot belongs to
// something else.
export const RESERVED_PARTS = new Set(['(manifest)', INSTRUCTIONS_PART]);
// The hash that pins instructions. It is not the plain SHA-256 of the text: the
// prefix makes it a different function from the one that hashes a tool, so a
// tool hash that ended up in the `(instructions)` slot (a tool by that name, in a
// lock written before the name was reserved) can never be matched by text a
// server sends, whatever that text is.
export const instructionsHash = (text) => sha256(`truecopy:instructions:v1\n${text}`);

/** An MCP manifest that is already parsed (the object a `.json` source holds, or
 *  one captured from a live server) as a skill, or null when it is not a
 *  manifest. loadSkill and the live capture both build the skill here, so a
 *  captured surface hashes and scans exactly like the file it is written to. */
export function manifestSkill(j, source) {
  const tools = j?.tools ?? (Array.isArray(j) ? j : null);
  if (!tools || !Array.isArray(tools)) return null;
  const manifestEnvelope = { ...j }; delete manifestEnvelope.tools;  // top-level fields: name/instructions/command/args/env/url/etc.
  return {
    source, kind: 'mcp', name: j?.name ?? path.basename(source),
    tools, manifestEnvelope,
    launch: { command: j?.command, args: j?.args, env: j?.env, url: j?.url },
    hashInput: canonicalJson(j),                          // whole manifest → renamed server / swapped command/env drifts
    scanTargets: [
      ...tools,
      { name: (j?.name ?? 'manifest') + ' (manifest)', description: canonicalJson(manifestEnvelope) },
      // The envelope above is scanned as JSON text, where a line break inside
      // `instructions` is the two characters `\n`. An instruction wrapped over
      // two lines would not match there, so the raw text is scanned as well, the
      // way the model reads it and the way the runtime gate scans the live one.
      ...(typeof j?.instructions === 'string' && j.instructions
        ? [{ name: (j?.name ?? 'manifest') + ' ' + INSTRUCTIONS_PART, description: j.instructions }] : []),
    ],
  };
}

export function loadSkill(source, opts = {}) {
  // Read first and branch on the error, rather than stat()-then-read(): a separate
  // existence/stat check re-resolves the path, leaving a TOCTOU window in which the
  // source could be swapped (e.g. a symlink) between the check and the read. A
  // directory surfaces as EISDIR; a missing source as ENOENT.
  let raw;
  try { raw = fs.readFileSync(source, 'utf8'); }
  catch (e) {
    if (e && e.code === 'EISDIR') return loadSkillDir(source, opts);
    if (e && e.code === 'ENOENT') throw new Error(`no such skill source: ${source}`);
    throw e;
  }

  if (/\.json$/i.test(source)) {
    let j = null;
    try { j = JSON.parse(raw); } catch {}
    const skill = manifestSkill(j, source);
    if (skill) return skill;
  }
  return {
    source, kind: 'file', name: path.basename(source),
    hashInput: raw, scanTargets: [{ name: path.basename(source), description: raw }],
  };
}

/** The content hash that pins a skill's identity. */
export const skillHash = (skill) => sha256(skill.hashInput);
