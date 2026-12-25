// canon — own your agent skills. Vet (scan), pin (lock + hash), and verify
// (drift) every skill & MCP server before it runs. The supply-chain gate that
// pairs with warden's runtime firewall: vet it → contain it.
import { loadSkill, manifestSkill, skillHash, joinScanText, PIECE_JOIN, INSTRUCTIONS_PART, RESERVED_PARTS, instructionsHash } from './skill.mjs';
import { scanSkill, detectionInfo } from './scan.mjs';
import { readLock, writeLock, updateLock, guardPath, DEFAULT_LOCK, LEGACY_LOCK, resolveLock } from './lock.mjs';
import { signHash, verifyHashSig, keyId, ensureKey } from './sign.mjs';
import { loadTrust, trustedSigner, trustKey, untrustKey, listTrust } from './trust.mjs';
import { sha256, canonicalJson } from './hash.mjs';

export { loadSkill, manifestSkill, skillHash, joinScanText, PIECE_JOIN, INSTRUCTIONS_PART, instructionsHash, scanSkill, detectionInfo, readLock, writeLock, updateLock, DEFAULT_LOCK, LEGACY_LOCK, resolveLock };
export { signHash, verifyHashSig, keyId, ensureKey };
export { loadTrust, trustedSigner, trustKey, untrustKey, listTrust };
export { captureServer, buildManifest } from './snapshot.mjs';
export { readMcpConfig, unwrapLaunch, wrapLaunch, gatePrefix } from './mcp-config.mjs';
export { captureConfigServer, scanLaunch, verifyLive, mcpStatus, gateConfig, ungateConfig } from './mcp-live.mjs';
export { claudeSkillRoots, discoverClaudeSkills, discoverClaudePluginSkills, discoverMarketplaceSkills, resolveClaudeSkill } from './claude.mjs';

// A per-part hash map (files of a skill dir, or tools of an MCP server), so a
// drift can be explained as added / removed / changed parts — not just "the hash moved".
function partsOf(skill) {
  if (skill.kind === 'skill') return Object.fromEntries(skill.files.map((f) => [f.path, f.hash]));
  if (skill.kind === 'mcp') {
    // A tool named like a non-tool part gets no part: its hash must not sit in a
    // slot that vouches for something else. The gate never serves such a tool.
    const parts = Object.fromEntries(skill.tools.map((t, i) => [t.name || `tool[${i}]`, sha256(canonicalJson(t))]).filter(([name]) => !RESERVED_PARTS.has(name)));
    // The manifest envelope (name/instructions/command/args/env/url/…) is part of
    // the pinned identity too, so a renamed server or a swapped launch command is
    // an explainable drift, not an invisible one.
    if (skill.manifestEnvelope) parts['(manifest)'] = sha256(canonicalJson(skill.manifestEnvelope));
    // The server's `instructions` get a part of their own. A client puts them in
    // front of the model next to the tool descriptions, and the runtime gate can
    // only hold the live ones to the pin if the lock carries their hash alone:
    // the envelope hash above mixes in the launch fields the gate never sees.
    const instructions = skill.manifestEnvelope?.instructions;
    if (typeof instructions === 'string' && instructions) parts[INSTRUCTIONS_PART] = instructionsHash(instructions);
    return parts;
  }
  return { [skill.name]: sha256(skill.hashInput) };
}

// Which parts of a lock entry disagree with the manifest it pins, in diffParts'
// shape, or null when none do. Every part the lock holds has to be one the
// manifest has, with the same hash. A part the manifest has and the lock lacks
// is not a disagreement: a pin made before a part existed has none, and the
// gate treats what is not pinned as unvetted. `(manifest)` is left alone: the
// gate never reads it.
function editedParts(pinned, actual) {
  if (!pinned || typeof pinned !== 'object') return null;
  const removed = [], changed = [];
  for (const k of Object.keys(pinned)) {
    if (k === '(manifest)') continue;
    if (!Object.hasOwn(actual, k)) removed.push(k);
    else if (actual[k] !== pinned[k]) changed.push(k);
  }
  return removed.length || changed.length ? { added: [], removed, changed } : null;
}

/** Scan a source for poisoning. → { skill, verdict, findings } */
export function scan(source) {
  const skill = loadSkill(source);
  return { skill, ...scanSkill(skill) };
}

/** Pin a vetted skill into the lock. Refuses to pin a flagged skill unless force. */
export function pin(source, opts = {}) {
  const skill = loadSkill(source);
  const loaded = skillHash(skill);
  // The source is read once more inside the guard. Scanning takes a while, and
  // a command that replaces the same file (`add --mcp` writing a manifest) may
  // have committed in between: the pin would then name bytes that are gone.
  // The guard is a file next to the lock while this runs: when the lock lives
  // inside the directory being pinned, it is not part of what was pinned.
  const unchanged = () => { try { return skillHash(loadSkill(source, { ignore: [guardPath(opts.lockPath || resolveLock())] })) === loaded; } catch { return false; } };
  return pinSkill(skill, {
    ...opts,
    check: (lock) => (opts.check && opts.check(lock)) || (unchanged() ? null : `${source} changed while it was being pinned: run the command again`),
  });
}

/**
 * Pin an already loaded skill. `pin` is this for a source on disk; a caller that
 * holds the content in memory (a manifest just captured from a live server)
 * comes here directly, and puts its file in place with `publish`.
 *
 * `check(lock)` and `publish(lock)` both run inside the lock's guard, in that order,
 * at the moment of the write. `check` sees the lock as it is then, so nothing
 * another process pinned since the caller last looked can be replaced unseen; a
 * reason (a string) refuses the pin and leaves the lock untouched. `publish`
 * writes whatever file the entry points at and returns how to take that back,
 * which happens if the lock update then fails. Nothing is published before the
 * check passes, so no other command can pin bytes that were only provisional.
 */
export function pinSkill(skill, { lockPath = resolveLock(), sign = false, force = false, name, check = null, publish = null } = {}) {
  const s = scanSkill(skill);
  if (s.verdict === 'flagged' && !force) return { ok: false, reason: 'flagged', findings: s.findings, skill };
  const hash = skillHash(skill);
  const key = name || skill.name;
  // Everything expensive — loading, scanning, hashing, signing — is done above,
  // OUTSIDE the guard. Only the read-modify-write is serialized, so a concurrent
  // pin queues for milliseconds rather than behind someone else's poison scan.
  const entry = {
    source: skill.source, kind: skill.kind, hash,
    scannedAt: new Date().toISOString(), verdict: s.verdict, findings: s.findings.length,
    ...(s.advisories?.length ? { advisories: s.advisories.length } : {}), // mentions noted at pin time, for the record
    ...((d) => (d ? { detection: d } : {}))(detectionInfo()), // WHAT this verdict was judged against — omitted if unreadable, never fatal
    parts: partsOf(skill),
    ...(sign ? { sig: signHash(hash), signed: true } : {}),
  };
  let refused = null;
  updateLock(lockPath, (lock, ctx) => {
    refused = check ? check(lock) || null : null;
    if (refused) return ctx.skip();
    if (publish) ctx.undo(publish(lock));
    lock.skills[key] = entry;
  });
  if (refused) return { ok: false, reason: 'refused', why: typeof refused === 'symbol' ? refused : String(refused), skill };
  return { ok: true, name: key, hash, verdict: s.verdict, signed: sign, skill, advisories: s.advisories?.length || 0 };
}

/** Un-pin a skill — remove its lock entry by exact name. → count removed (0 or 1).
 *  The guided mirror of `pin`: hand-deleting from a signed lock is exactly the
 *  manual editing canon exists to discourage. A no-op removal never writes (so it
 *  can't create an empty lock), and a corrupt lock still fails CLOSED via readLock. */
export function unpin(name, { lockPath = resolveLock() } = {}) {
  return updateLock(lockPath, (lock, ctx) => {
    if (!(name in lock.skills)) { ctx.skip(); return 0; }
    delete lock.skills[name];
    return 1;
  });
}

/** Re-derive every pinned skill and classify it against the lock.
 *  Fails CLOSED on a missing or corrupt lock — a present-but-empty lock stays
 *  ok:true (legitimately nothing pinned). */
export function verify({ lockPath = resolveLock(), trustPath, requireSigned = false, lock = null } = {}) {
  // `lock`: a lock the caller has already read and is about to act on, so what
  // gets verified and what gets used are the same entries (see verifyLive).
  if (!lock) {
    try { lock = readLock(lockPath, { mustExist: true }); }
    catch (e) { return { ok: false, error: e.message, results: [] }; }
  }
  const trust = loadTrust({ trustPath });
  const results = Object.entries(lock.skills).map(([name, entry]) => verifyOne(name, entry, trust));
  // Opt-in strict policy: reject any entry that lacks a valid signature from a
  // TRUSTED key. Without it, `--sign` only helps if you also *look* — a lock
  // substitution that strips `sig`+`signed` and re-points at other clean-scanning
  // bytes verifies `ok`. requireSigned makes that fail closed: an ok-but-unsigned
  // (or force-accepted-unsigned) entry becomes `unsigned`. Entries already failing
  // (drifted/poisoned/untrusted/missing) are untouched.
  if (requireSigned) for (const r of results) {
    if (r.status === 'ok' && !(r.signed && r.signer)) { r.status = 'unsigned'; r.requiredSignature = true; }
  }
  return { ok: results.every((r) => r.status === 'ok'), results };
}

function verifyOne(name, entry, trust) {
  let skill;
  try { skill = loadSkill(entry.source); }
  catch { return { name, status: 'missing', source: entry.source }; }
  const hash = skillHash(skill);
  // `entry.parts || {}` (not diffParts' default) because a hostile lock can carry
  // parts:null — the default only fills `undefined`, so `k in null` would throw an
  // uncaught TypeError up through verify() (diff() already guards this the same way).
  if (hash !== entry.hash) return { name, status: 'drifted', source: entry.source, ...diffParts(entry.parts || {}, partsOf(skill)) };
  // What an entry says it is has to be what its source is. The runtime gate
  // takes an entry marked `mcp` as a server's pin, and a signature covers `hash`
  // alone: a signed skill relabelled `mcp` in the lock would keep its valid
  // signature and hand the gate whatever parts were written beside it.
  if (typeof entry.kind === 'string' && entry.kind !== skill.kind) {
    return { name, status: 'drifted', source: entry.source, lockEdited: true, added: [], removed: [], changed: ['(kind)'] };
  }
  // The gate serves a tool, or a server's instructions, on the strength of the
  // part hashes in the lock, which the signature does not cover either. So an
  // MCP entry whose parts are not the manifest's own is an edited lock: the
  // pinned file is intact, but the gate would enforce something nobody pinned.
  if (skill.kind === 'mcp') {
    const edited = editedParts(entry.parts, partsOf(skill));
    if (edited) return { name, status: 'drifted', source: entry.source, lockEdited: true, ...edited };
  }
  const s = scanSkill(skill);
  // A `--force` pin recorded verdict:'flagged' — the human read these exact bytes
  // and accepted the findings, so an UNCHANGED artifact doesn't re-fail on them.
  // A skill pinned CLEAN that now scans flagged (same bytes, newer detection) still
  // fails: nobody accepted those findings.
  const accepted = s.verdict === 'flagged' && entry.verdict === 'flagged';
  if (s.verdict === 'flagged' && !accepted) {
    // Pinned CLEAN, flagged NOW, and the hash already matched above — so the bytes
    // did not change; the detection did. Same fail-closed `poisoned` (nobody
    // accepted these findings), but tagged so the CLI can say "this is not a
    // tamper" — only for entries that carry a pin-time detection stamp; older
    // locks get exactly today's bare report.
    const explain = entry.verdict === 'clean' && entry.detection
      ? { detectionChanged: true, pinnedDetection: entry.detection, currentDetection: detectionInfo() }
      : {};
    return { name, status: 'poisoned', source: entry.source, findings: s.findings, ...explain };
  }
  if (entry.signed || entry.sig) {
    // A signature that was STRIPPED or forged-against-a-different-hash fails the
    // crypto check → `unsigned` (trust the recorded `signed` flag, not just a
    // present `sig`, so deleting `sig` can't downgrade a tamper-stamp to "ok").
    if (!verifyHashSig(hash, entry.sig)) return { name, status: 'unsigned', source: entry.source };
    // Cryptographically valid, but anyone can sign with their OWN key — so the
    // signer must be in your trust set. A valid signature from an unknown key is
    // `untrusted` (fails closed), not silently accepted.
    const signer = trustedSigner(entry.sig.pub, trust);
    if (!signer) return { name, status: 'untrusted', source: entry.source, keyId: keyId(entry.sig.pub) };
    return { name, status: 'ok', source: entry.source, signed: true, signer, ...(accepted ? { accepted: true } : {}) };
  }
  return { name, status: 'ok', source: entry.source, signed: false, ...(accepted ? { accepted: true } : {}) };
}

/** What changed in a source since it was pinned. */
export function diff(source, { lockPath = resolveLock(), name } = {}) {
  const skill = loadSkill(source);
  const key = name || skill.name;
  const entry = readLock(lockPath).skills[key];
  if (!entry) return { name: key, status: 'unpinned' };
  const now = skillHash(skill);
  if (now === entry.hash) return { name: key, status: 'ok' };
  return { name: key, status: 'drifted', was: entry.hash, now, ...diffParts(entry.parts || {}, partsOf(skill)) };
}

function diffParts(before = {}, after = {}) {
  const added = [], removed = [], changed = [];
  for (const k of Object.keys(after)) if (!(k in before)) added.push(k); else if (before[k] !== after[k]) changed.push(k);
  for (const k of Object.keys(before)) if (!(k in after)) removed.push(k);
  return { added, removed, changed };
}

export { partsOf, diffParts };
